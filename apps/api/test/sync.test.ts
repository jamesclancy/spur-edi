import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemorySecretStore,
} from '@spur/adapters-local';
import { RATE_LIMIT_DEFAULTS } from '@spur/domain';
import { checkSample, dryRunRoute } from '@spur/engine';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import type { CompiledConfig, SecretStore } from '@spur/ports';
import { compileMapping, createQuickJsRuntime } from '@spur/script-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuthenticator } from '../src/auth.ts';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import { startLocalServer } from '../src/node-adapter.ts';
import { PLACEHOLDER_SECRET, placeholderSecrets } from '../src/placeholder-secrets.ts';
import { createRateLimiter, RATE_LIMIT_NAMESPACE, rateLimitWindow } from '../src/rate-limit.ts';
import {
  createSyncHandler,
  SYNC_BUDGET_MS,
  SYNC_MAX_BODY_BYTES,
  type SyncDeps,
} from '../src/sync.ts';
import {
  captureLogger,
  clock,
  FakeRepo,
  FakeUserinfo,
  KEY_IDS,
  offlineChannelClients,
  sign,
  T,
  U,
  verifier,
} from './fakes.ts';

// WP-821: `POST /sync/{tenant}/validate` and `/translate` through the local server (REQ-API-015,
// Q-963), over memory stores, the real authenticator and limiter and the QuickJS sandbox.

const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const IN = id(0xc1);
const OUT = id(0xc2);
const BUYER = id(0xe1);

const packs = new URL('../../../packages/grammar-packs/samples/', import.meta.url);
/** Without its code list references: the tenant here has no code lists. */
const withoutCodes = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(withoutCodes)
    : typeof value === 'object' && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => k !== 'codes')
            .map(([k, v]) => [k, withoutCodes(v)]),
        )
      : value;
const grammarOf = (path: string, format: 'yaml' | 'json') =>
  withoutCodes(parseGrammar(readFileSync(new URL(path, packs), 'utf8'), format)) as ReturnType<
    typeof parseGrammar
  >;
const ORDERS_GRAMMAR = grammarOf('edifact/ORDERS_D96A.sample.yaml', 'yaml');
const JSON_GRAMMAR = grammarOf('json/acme_order_v1.sample.json', 'json');

const message = (ref: string) =>
  `UNH+${ref}+ORDERS:D:96A:UN'BGM+220+PO-${ref}+9'DTM+137:20261221:102'NAD+BY+B::9'NAD+SU+S::9'LIN+1++ITEM:EN'QTY+21:1'UNS+S'UNT+9+${ref}'`;
const interchange = (count: number) =>
  `UNB+UNOC:3+SPURBUYER:ZZ+SPURSUPPLIER:ZZ+261221:0930+IC1'${Array.from({ length: count }, (_, i) => message(String(i + 1))).join('')}UNZ+${count}+IC1'`;
const ORDERS = interchange(1);
const BROKEN = ORDERS.replace("BGM+220+PO-1+9'", "BGM+220+PO-1+9+X+Y+Z+Q'");

const exampleSource = readFileSync(
  new URL(
    '../../../packages/test-fixtures/mappings/samples/edifact-orders-to-json/mapping.ts',
    import.meta.url,
  ),
  'utf8',
);
const LOOP = `import { defineMapping } from '@spur/mapping-sdk';
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map() { for (;;) {} },
});
`;

async function mappingBundle(source: string): Promise<CompiledConfig['mappingBundles'][number]> {
  const compiled = await compileMapping({ entry: { path: 'mapping.ts', source } });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const { compiledJs, sourceMap, sdkVersion, sourceHash } = compiled;
  return {
    mappingId: 'm1',
    mappingVersionId: 'm1-v1',
    code: 'ORDERS_JSON',
    version: 1,
    fromEditype: 'edifact',
    fromMessageType: 'ORDERS_D96A',
    toEditype: 'json',
    toMessageType: 'acme_order_v1',
    compiledJs,
    sourceMap,
    sdkVersion,
    sourceHash,
  };
}

const partner = (pid: string, code: string, value: string) => ({
  id: pid,
  code,
  name: code,
  isSelf: false,
  ackSlaMinutes: 60,
  attributes: {},
  identifiers: [{ standard: 'edifact', qualifier: 'ZZ', value }],
  groupIds: [],
});

/** An EDIFACT profile naming a recipient reference (UNB S005) and an application password (UNG 0058). */
const SECRET_PROFILE: CompiledConfig['envelopeProfiles'][number] = {
  id: 'p',
  editype: 'edifact',
  settings: {
    editype: 'edifact',
    unaEmission: 'when-non-default',
    syntaxIdentifier: 'UNOC',
    syntaxVersion: '3',
    sender: { id: 'SPUR', qualifier: 'ZZ' },
    recipient: { id: 'DEMOBUYER', qualifier: 'ZZ' },
    testIndicator: false,
    recipientReferenceRef: 'partner/unb',
    recipientReferenceQualifier: 'AA',
    groups: {
      sender: { id: 'GS' },
      recipient: { id: 'GR' },
      applicationPasswordRef: 'partner/ung',
    },
  },
};

/** The section 10 example route: ORDERS D96A in on `IN`, the example mapping, JSON out. */
async function config(tenantId: string, source = exampleSource): Promise<CompiledConfig> {
  const channel = (cid: string, direction: 'in' | 'out') => ({
    id: cid,
    code: direction.toUpperCase(),
    name: direction,
    direction,
    type: 'localdir',
    settings: {},
    timezone: 'UTC',
    archive: false,
  });
  const grammar = (g: typeof ORDERS_GRAMMAR) => ({
    id: g.messageType,
    editype: g.editype,
    messageType: g.messageType,
    version: g.version,
    checksum: '',
    body: g as unknown as CompiledConfig['grammars'][number]['body'],
  });
  const mapping = await mappingBundle(source);
  return {
    tenantId,
    version: 1,
    checksum: '',
    builtAt: '2026-12-21T00:00:00.000Z',
    alertRules: [],
    webhooks: [],
    routes: [
      {
        id: id(0xd1),
        code: 'ORDERS',
        name: 'Orders',
        mode: 'translate',
        settings: {},
        inbound: [{ id: 'in', channelId: IN, unknownPartnerPolicy: 'accept', seq: 1 }],
        outbound: [{ id: 'out', channelId: OUT, mergePolicy: { kind: 'none' }, seq: 1 }],
      },
      {
        // WP-838b: re-enveloped under a profile with both EDIFACT password references.
        id: id(0xd2),
        code: 'PASS',
        name: 'Passthrough',
        mode: 'passthrough',
        settings: {},
        inbound: [{ id: 'in', channelId: IN, unknownPartnerPolicy: 'accept', seq: 1 }],
        outbound: [{ id: 'out', channelId: OUT, mergePolicy: { kind: 'none' }, seq: 1 }],
      },
    ],
    translationRules: [
      {
        id: 'rule',
        fromEditype: 'edifact',
        fromMessageType: 'ORDERS_D96A',
        alt: '',
        mappingId: mapping.mappingId,
        mappingVersionId: mapping.mappingVersionId,
        priority: 0,
      },
    ],
    grammars: [grammar(ORDERS_GRAMMAR), grammar(JSON_GRAMMAR)],
    mappingBundles: [mapping],
    codeLists: [],
    envelopeProfiles: [SECRET_PROFILE],
    partners: [partner(BUYER, 'BUYER', 'SPURBUYER'), partner(id(0xe2), 'SUPPLIER', 'SPURSUPPLIER')],
    partnerGroups: [],
    channels: [channel(IN, 'in'), channel(OUT, 'out')],
  };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function setup(
  options: {
    source?: string;
    budgetMs?: number;
    maxOutputBytes?: number;
    /** No snapshot for globex: a tenant that has published nothing yet. */
    noGlobex?: boolean;
    authenticator?: SyncDeps['authenticator'];
  } = {},
) {
  const repo = new FakeRepo();
  const snapshots = new MemoryConfigSnapshots();
  await snapshots.publish(T.acme, await config(T.acme, options.source));
  if (!options.noGlobex) await snapshots.publish(T.globex, await config(T.globex));
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const logger = captureLogger();
  const metrics: string[] = [];
  const rateLimiter = createRateLimiter({
    tracking,
    clock,
    limits: RATE_LIMIT_DEFAULTS,
    logger,
    metrics: (line) => metrics.push(line),
    timeoutMs: 60_000,
  });
  const channels = apiChannelRegistry({
    ...offlineChannelClients,
    clock,
    localdir: false,
    destinations: { enforce: false, allowedNetworks: [] },
  });
  // The real store, holding the profile's passwords: what a wiring mistake would hand the handler.
  const realSecrets = new MemorySecretStore();
  await realSecrets.put('partner/unb', { password: 'S3CRETUNB' });
  await realSecrets.put('partner/ung', { password: 'S3CRETUNG' });
  const deps: SyncDeps & { secrets: SecretStore } = {
    authenticator:
      options.authenticator ??
      createAuthenticator({
        verifier,
        repo,
        clock,
        userinfo: new FakeUserinfo(),
        profiles: repo,
        mfaPolicy: repo,
      }),
    rateLimiter,
    snapshots,
    secrets: realSecrets,
    scripts: createQuickJsRuntime(),
    channels,
    clock,
    logger,
    metrics: (line) => metrics.push(line),
    mcpClientIds: new Set(['mcp-app']),
    ...(options.budgetMs === undefined ? {} : { budgetMs: options.budgetMs }),
    ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
  };
  const server = await startLocalServer({
    graphql: (_req, res) => {
      res.statusCode = 418;
      res.end();
    },
    sync: createSyncHandler(deps),
    port: 0,
    host: '127.0.0.1',
  });
  servers.push(server);
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const call = async (
    path: string,
    body: BodyInit | null,
    headers: Record<string, string> = {},
    init: RequestInit = {},
  ) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers,
      body,
      ...init,
    });
    const text = await response.text();
    // biome-ignore lint/suspicious/noExplicitAny: answers are read dynamically in tests
    const json: any = text === '' ? null : JSON.parse(text);
    return { status: response.status, headers: response.headers, json };
  };
  return { repo, snapshots, tracking, blobs, logger, metrics, call, deps, channels };
}

const adminKey = (repo: FakeRepo) => ({ 'x-api-key': repo.rawKeys.adminByAdmin });
const viewerKey = (repo: FakeRepo) => ({ 'x-api-key': repo.rawKeys.viewerByAdmin });
const bearer = async (sub: string) => ({ authorization: `Bearer ${await sign({ sub })}` });

const VALIDATE = '/sync/acme/validate?grammar=ORDERS_D96A';
const TRANSLATE = '/sync/acme/translate?route=ORDERS';

describe('WP-821 POST /sync/{tenant}/validate', () => {
  it('REQ-API-015 WP-821 AC1 a valid D96A ORDERS answers 200 ok true and no issues', async () => {
    const { repo, call } = await setup();
    const { status, json, headers } = await call(VALIDATE, ORDERS, adminKey(repo));
    expect(status).toBe(200);
    expect(json).toEqual({ ok: true, documents: 1, issues: [] });
    expect(headers.get('cache-control')).toBe('no-store');
  });

  it('REQ-API-015 WP-821 AC1 a broken ORDERS answers 200 ok false with the issues parseSample reports', async () => {
    const { repo, call } = await setup();
    const { status, json } = await call(`${VALIDATE}&version=1`, BROKEN, adminKey(repo));
    expect(status).toBe(200);
    const grammar = loadGrammar(
      `edifact/ORDERS_D96A@${ORDERS_GRAMMAR.version}`,
      grammarSource([ORDERS_GRAMMAR]),
    ).compiled;
    // `parseSample` reports `checkSample`'s issues (apps/api/src/sources/grammars.ts).
    const expected = checkSample(grammar, [], Buffer.from(BROKEN));
    expect(json.ok).toBe(false);
    expect(json.issues).toEqual(expected.issues);
    expect(json.issues[0]).toMatchObject({ code: 'PARSE_STRUCTURE', severity: 'error' });
  });

  it.each([
    ['an unknown grammar', '/sync/acme/validate?grammar=NOPE', 'NOT_FOUND'],
    ['no grammar', '/sync/acme/validate', 'FIELD_INVALID'],
    ['a version that is not a number', `${VALIDATE}&version=x`, 'FIELD_INVALID'],
  ])('WP-821 AC7 %s answers 400 with a code', async (_name, path, code) => {
    const { repo, call } = await setup();
    const { status, json } = await call(path, ORDERS, adminKey(repo));
    expect(status).toBe(400);
    expect(json).toMatchObject({ code, field: 'grammar' });
  });
});

describe('WP-821 POST /sync/{tenant}/translate', () => {
  it('REQ-API-015 WP-821 AC2 the section 10 route answers the dry run output, placeholders true, and changes no store', async () => {
    const { repo, call, snapshots, tracking, channels, deps } = await setup();
    await tracking.resetCounter(T.acme, 'invoice', 41n);
    const before = await snapshots.current(T.acme);
    const { status, json } = await call(TRANSLATE, ORDERS, adminKey(repo));
    expect(status).toBe(200);
    const dry = await dryRunRoute(
      {
        snapshots,
        scratch: {
          clock,
          secrets: placeholderSecrets,
          scripts: deps.scripts,
          blobs: new MemoryBlobStore({ clock }),
          tracking: createMemoryTrackingStore({ clock }),
        },
        channels,
      },
      { tenantId: T.acme, routeId: id(0xd1), bytes: Buffer.from(ORDERS) },
    );
    expect(json).toEqual({
      ok: true,
      documents: 1,
      issues: [],
      placeholders: true,
      outputs: [
        {
          editype: 'json',
          messageType: 'acme_order_v1',
          contentType: 'application/json',
          encoding: 'utf8',
          body: dry.outputs[0]?.preview,
        },
      ],
    });
    expect(JSON.parse(json.outputs[0].body)).toMatchObject({ header: { orderNumber: 'PO-1' } });
    // No run, no counter move, no new snapshot; the limiter's window is the only tracking write.
    expect((await tracking.listRuns(T.acme, {})).items).toEqual([]);
    expect(await tracking.getCounter(T.acme, 'invoice')).toBe(41n);
    expect((await snapshots.current(T.acme)).version).toBe(before.version);
  });

  it('REQ-CH-004 WP-838b AC1 AC3 envelope passwords in the outputs are placeholders, never the stored values', async () => {
    const { repo, call, logger } = await setup();
    const { status, json } = await call('/sync/acme/translate?route=PASS', ORDERS, adminKey(repo));
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, placeholders: true });
    const body: string = json.outputs[0].body;
    expect(body).toContain(`+1+${PLACEHOLDER_SECRET}:AA'UNG+`);
    expect(body).toContain(`+${PLACEHOLDER_SECRET}'UNH`);
    expect(JSON.stringify({ json, lines: logger.lines })).not.toContain('S3CRET');
  });

  it('WP-821 AC2 a broken body answers 200 ok false with its issues and no outputs', async () => {
    const { repo, call } = await setup();
    const { status, json } = await call(TRANSLATE, BROKEN, adminKey(repo));
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: false, outputs: [], placeholders: true });
    expect(json.issues[0]).toMatchObject({ code: 'PARSE_STRUCTURE' });
  });

  it.each([
    ['an unknown route', '/sync/acme/translate?route=NOPE', 'route'],
    ['an unknown channel', `${TRANSLATE}&channel=NOPE`, 'channel'],
    ['no route', '/sync/acme/translate', 'route'],
  ])('WP-821 AC7 %s answers 400 with a code', async (_name, path, field) => {
    const { repo, call } = await setup();
    const { status, json } = await call(path, ORDERS, adminKey(repo));
    expect(status).toBe(400);
    expect(json).toMatchObject({ field });
    expect(['NOT_FOUND', 'FIELD_INVALID']).toContain(json.code);
  });

  it('WP-821 AC7 more than 10 outputs answers 422 TOO_MANY_OUTPUTS', async () => {
    const { repo, call } = await setup();
    const { status, json } = await call(TRANSLATE, interchange(11), adminKey(repo));
    expect(status).toBe(422);
    expect(json).toMatchObject({ code: 'TOO_MANY_OUTPUTS' });
  });

  it('REQ-SCR-003 WP-821 AC3 a mapping that loops answers within the time limit with the mapping timeout issue', async () => {
    const { repo, call } = await setup({ source: LOOP, budgetMs: 300 });
    const started = Date.now();
    const { status, json } = await call(TRANSLATE, ORDERS, adminKey(repo));
    // Well under the sandbox's 5-second CPU limit: the call's own time limit answered.
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: false, outputs: [] });
    expect(json.issues).toEqual([expect.objectContaining({ code: 'MAPPING_TIMEOUT' })]);
  });

  it('REQ-API-015 WP-821 AC3 the time limit answers even when the sandbox never does', async () => {
    expect(SYNC_BUDGET_MS).toBe(10_000);
    const { repo, deps } = await setup({ budgetMs: 200 });
    let runs = 0;
    const handler = createSyncHandler({
      ...deps,
      // A sandbox that never answers: only the call's own race can end the call.
      scripts: {
        open: async () => ({
          run: () => {
            runs += 1;
            return new Promise<never>(() => {});
          },
          close: async () => {},
        }),
      },
    });
    const started = Date.now();
    const response = await handler(
      new Request('http://api.test/sync/acme/translate?route=ORDERS', {
        method: 'POST',
        headers: adminKey(repo),
        body: ORDERS,
      }),
    );
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(runs).toBe(1);
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json).toMatchObject({ ok: false, outputs: [], placeholders: true });
    expect(json.issues).toEqual([expect.objectContaining({ code: 'MAPPING_TIMEOUT' })]);
  });
});

describe('WP-821 limits, auth and roles', () => {
  it('WP-821 AC3 a body of 1 MiB + 1 byte answers 413', async () => {
    const { repo, call } = await setup();
    const { status, json } = await call(
      VALIDATE,
      Buffer.alloc(SYNC_MAX_BODY_BYTES + 1, 0x41),
      adminKey(repo),
    );
    expect(SYNC_MAX_BODY_BYTES).toBe(1024 * 1024);
    expect(status).toBe(413);
    expect(json).toMatchObject({ code: 'FILE_TOO_LARGE' });
  });

  it('WP-821 AC3 a declared length over 1 MiB answers 413 before authentication', async () => {
    const { deps } = await setup();
    let authenticated = 0;
    const handler = createSyncHandler({
      ...deps,
      authenticator: {
        authenticate: async () => {
          authenticated += 1;
          throw new Error('not reached');
        },
      },
    });
    const response = await handler(
      new Request('http://api.test/sync/acme/validate?grammar=ORDERS_D96A', {
        method: 'POST',
        headers: { 'content-length': String(SYNC_MAX_BODY_BYTES + 1) },
        body: ORDERS,
      }),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(authenticated).toBe(0);
  });

  it('WP-821 AC3 a streamed body without a length is cut off at the limit, not read to the end', async () => {
    const { repo, call } = await setup();
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x41);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Stops by itself only far past the limit, so a reader that read on would be seen.
        if (pulled > 64 * SYNC_MAX_BODY_BYTES) return controller.close();
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const { status } = await call(VALIDATE, endless, adminKey(repo), {
      duplex: 'half',
    } as RequestInit);
    expect(status).toBe(413);
    expect(pulled).toBeLessThan(16 * SYNC_MAX_BODY_BYTES);
  });

  it('REQ-SEC-001 WP-821 AC4 a key of tenant A on tenant B answers 404', async () => {
    const { repo, call } = await setup();
    for (const path of ['/sync/globex/validate?grammar=ORDERS_D96A', '/sync/nope/validate']) {
      const { status } = await call(path, ORDERS, adminKey(repo));
      expect(status).toBe(404);
    }
    // A user who is not a member of the path's tenant: 404 as well.
    const { status } = await call(
      '/sync/globex/validate?grammar=ORDERS_D96A',
      ORDERS,
      await bearer('sub-bob'),
    );
    expect(status).toBe(404);
  });

  it('WP-821 AC4 a viewer may validate and gets 403 on translate', async () => {
    const { repo, call } = await setup();
    expect((await call(VALIDATE, ORDERS, viewerKey(repo))).status).toBe(200);
    expect((await call(TRANSLATE, ORDERS, viewerKey(repo))).json).toMatchObject({
      code: 'FORBIDDEN',
    });
    expect((await call(TRANSLATE, ORDERS, viewerKey(repo))).status).toBe(403);
    // Ada is a viewer of globex: her token picks the tenant from the path.
    const ada = await bearer('sub-ada');
    expect((await call('/sync/globex/validate?grammar=ORDERS_D96A', ORDERS, ada)).status).toBe(200);
    expect((await call('/sync/globex/translate?route=ORDERS', ORDERS, ada)).status).toBe(403);
    // Bob is an operator of acme.
    expect((await call(TRANSLATE, ORDERS, await bearer('sub-bob'))).status).toBe(200);
  });

  it('REQ-SEC-015 WP-821 a scoped member is refused on both endpoints', async () => {
    const { repo, call } = await setup();
    repo.scopes.set(`${T.acme}:${U.bob}`, [BUYER]);
    const bob = await bearer('sub-bob');
    expect((await call(VALIDATE, ORDERS, bob)).status).toBe(403);
    expect((await call(TRANSLATE, ORDERS, bob)).status).toBe(403);
  });

  it('WP-821 no credential answers 401; a bad one too', async () => {
    const { call } = await setup();
    expect((await call(VALIDATE, ORDERS)).status).toBe(401);
    expect((await call(VALIDATE, ORDERS, { 'x-api-key': 'spur_nope' })).status).toBe(401);
  });

  it('WP-821 an unknown endpoint answers 404 and another method 405', async () => {
    const { repo, call } = await setup();
    expect((await call('/sync/acme/other', ORDERS, adminKey(repo))).status).toBe(404);
    expect((await call(VALIDATE, null, adminKey(repo), { method: 'PUT' })).status).toBe(405);
  });

  it('REQ-API-014 WP-821 AC5 the 61st call in a minute answers 429 with Retry-After', async () => {
    const { repo, call } = await setup();
    const limit = RATE_LIMIT_DEFAULTS.syncPerMinute;
    expect(limit).toBe(60);
    for (let n = 0; n < limit; n++) {
      expect((await call(VALIDATE, ORDERS, adminKey(repo))).status).toBe(200);
    }
    const { status, headers, json } = await call(VALIDATE, ORDERS, adminKey(repo));
    expect(status).toBe(429);
    expect(Number(headers.get('retry-after'))).toBeGreaterThan(0);
    expect(json).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('CR-094 WP-821 an MCP request translates only when the tenant turned payload access on', async () => {
    const { repo, call } = await setup();
    const mcp = {
      ...adminKey(repo),
      'spur-mcp-tool': 'spur.translate',
      'spur-mcp-call': '01940000-0000-7000-8000-00000000abcd',
    };
    const off = await call(TRANSLATE, ORDERS, mcp);
    expect(off.status).toBe(403);
    expect(off.json).toMatchObject({ code: 'FORBIDDEN', reason: 'MCP_PAYLOAD_ACCESS_OFF' });
    // Validate returns no payload content.
    expect((await call(VALIDATE, ORDERS, mcp)).status).toBe(200);
    repo.mcpTenants.add(T.acme);
    expect((await call(TRANSLATE, ORDERS, mcp)).status).toBe(200);
  });

  it('CR-094 WP-821 half-present MCP headers, or an MCP app token, are MCP requests too', async () => {
    const { repo, call } = await setup();
    const half = { ...adminKey(repo), 'spur-mcp-tool': 'spur.translate' };
    expect((await call(TRANSLATE, ORDERS, half)).status).toBe(403);
    const app = { authorization: `Bearer ${await sign({ sub: 'sub-bob', client_id: 'mcp-app' })}` };
    expect((await call(TRANSLATE, ORDERS, app)).json).toMatchObject({
      reason: 'MCP_PAYLOAD_ACCESS_OFF',
    });
  });

  it('CR-041 WP-821 a user without MFA in a tenant that requires it answers 403', async () => {
    const { repo, call } = await setup();
    repo.mfaTenants.add(T.acme);
    const { status, json } = await call(VALIDATE, ORDERS, await bearer('sub-bob'));
    expect(status).toBe(403);
    expect(json).toMatchObject({ code: 'FORBIDDEN', reason: 'MFA_REQUIRED' });
  });

  it('WP-821 AC7 a tenant without a published configuration answers 400', async () => {
    const { call } = await setup({ noGlobex: true });
    const ada = await bearer('sub-ada');
    const { status, json } = await call('/sync/globex/validate?grammar=ORDERS_D96A', ORDERS, ada);
    expect(status).toBe(400);
    expect(json).toMatchObject({ code: 'NOT_FOUND', field: 'grammar' });
  });

  it('WP-821 a path that does not decode answers 404', async () => {
    const { repo, call } = await setup();
    expect((await call('/sync/%E0%A4%A/validate', ORDERS, adminKey(repo))).status).toBe(404);
  });

  it('WP-821 AC6 an unexpected failure answers 500 and logs its code only', async () => {
    const { call, logger } = await setup({
      authenticator: {
        authenticate: async () => {
          throw new Error('connection to 10.0.0.1 refused password=x');
        },
      },
    });
    const { status, json } = await call(VALIDATE, ORDERS, { 'x-api-key': 'spur_any' });
    expect(status).toBe(500);
    expect(json).toEqual({ code: 'INTERNAL', message: 'Internal error' });
    expect(logger.lines).toContainEqual({
      message: 'sync call failed',
      data: { endpoint: 'validate', errorCode: 'INTERNAL' },
    });
    expect(JSON.stringify(logger.lines)).not.toContain('password');
  });

  it('WP-821 outputs over the answer size limit answer 422 OUTPUTS_TOO_LARGE', async () => {
    const { repo, call } = await setup({ maxOutputBytes: 10 });
    const { status, json } = await call(TRANSLATE, ORDERS, adminKey(repo));
    expect(status).toBe(422);
    expect(json).toMatchObject({ code: 'OUTPUTS_TOO_LARGE' });
  });

  it('WP-821 AC6 no log line, metric or stored item holds the body or the outputs', async () => {
    const { repo, call, logger, metrics, tracking } = await setup();
    await call(TRANSLATE, ORDERS, adminKey(repo));
    await call(VALIDATE, BROKEN, adminKey(repo));
    await call(TRANSLATE, interchange(11), adminKey(repo));
    // The only stored item is the limiter's window: a count under the key id and the minute.
    const window = rateLimitWindow(
      {
        kind: 'api-key',
        userId: U.ada,
        tenantId: T.acme,
        role: 'admin',
        apiKeyId: KEY_IDS.adminByAdmin,
      },
      'sync',
      clock.now(),
    );
    const state = await tracking.getState(T.acme, RATE_LIMIT_NAMESPACE, window.key);
    expect(state?.value).toBe(3);
    const seen = JSON.stringify({ lines: logger.lines, metrics, state });
    for (const content of ['PO-1', 'BGM', 'UNB', 'SPURBUYER', 'orderNumber']) {
      expect(seen).not.toContain(content);
    }
    expect(logger.lines.filter((l) => l.message === 'sync call')).toHaveLength(3);
  });

  it('REQ-CON-008 WP-838b AC5 the sync log line names the principal kind, never the principal', async () => {
    const { repo, call, logger } = await setup();
    await call(TRANSLATE, ORDERS, adminKey(repo));
    await call(VALIDATE, ORDERS, await bearer('sub-bob'));
    const lines = logger.lines.filter((l) => l.message === 'sync call');
    expect(lines.map((l) => (l.data as { principalKind?: unknown }).principalKind)).toEqual([
      'api-key',
      'user',
    ]);
    const seen = JSON.stringify(lines);
    for (const principal of [U.ada, U.bob, KEY_IDS.adminByAdmin])
      expect(seen).not.toContain(principal);
  });

  it('WP-821 SyncCalls and SyncDurationMs are emitted by endpoint and outcome', async () => {
    const { repo, call, metrics } = await setup();
    await call(VALIDATE, ORDERS, adminKey(repo));
    await call(TRANSLATE, ORDERS, viewerKey(repo));
    const lines = metrics.map((m) => JSON.parse(m));
    const of = (name: string) =>
      lines
        .filter((l) => name in l)
        .map((l) => ({ endpoint: l.endpoint, outcome: l.outcome, unit: unitOf(l) }));
    const unitOf = (l: { _aws: { CloudWatchMetrics: { Metrics: { Unit: string }[] }[] } }) =>
      l._aws.CloudWatchMetrics[0]?.Metrics[0]?.Unit;
    expect(of('SyncCalls')).toEqual([
      { endpoint: 'validate', outcome: 'ok', unit: 'Count' },
      { endpoint: 'translate', outcome: 'refused', unit: 'Count' },
    ]);
    expect(of('SyncDurationMs')).toEqual([
      { endpoint: 'validate', outcome: 'ok', unit: 'Milliseconds' },
      { endpoint: 'translate', outcome: 'refused', unit: 'Milliseconds' },
    ]);
  });
});
