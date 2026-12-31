import { readFileSync } from 'node:fs';
import { MemoryBlobStore, MemoryConfigSnapshots, MemorySecretStore } from '@spur/adapters-local';
import { parseGrammar } from '@spur/grammar';
import { stagingKey } from '@spur/graphql';
import type { CompiledConfig, SecretStore } from '@spur/ports';
import { createQuickJsRuntime } from '@spur/script-runtime';
import { describe, expect, it } from 'vitest';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import { PLACEHOLDER_SECRET } from '../src/placeholder-secrets.ts';
import { type DryRunDeps, routeDryRun } from '../src/sources/dry-run.ts';
import { clock, offlineChannelClients, T } from './fakes.ts';

// WP-504c: the real `RoutesSource.dryRun` over memory stores standing in for the real ones, each
// call recorded, so a test sees what the dry run read and that it wrote nothing.

const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const ROUTE = id(0xd1);
const OTHER_ROUTE = id(0xd2);
const IN = id(0xc1);
const OUT = id(0xc2);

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

const grammar = withoutCodes(
  parseGrammar(
    readFileSync(
      new URL(
        '../../../packages/grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml',
        import.meta.url,
      ),
      'utf8',
    ),
    'yaml',
  ),
) as ReturnType<typeof parseGrammar>;

const ORDERS =
  "UNB+UNOC:3+SPURBUYER:ZZ+SPURSUPPLIER:ZZ+261221:0930+IC1'UNH+1+ORDERS:D:96A:UN'BGM+220+PO-1+9'DTM+137:20261221:102'NAD+BY+B::9'NAD+SU+S::9'LIN+1++ITEM:EN'QTY+21:1'UNS+S'UNT+9+1'UNZ+1+IC1'";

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

/** A passthrough route from one inbound channel to one outbound channel. */
function config(tenantId: string, routeId: string, passwords = false): CompiledConfig {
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
  return {
    tenantId,
    version: 1,
    checksum: '',
    builtAt: '2026-12-21T00:00:00.000Z',
    alertRules: [],
    webhooks: [],
    routes: [
      {
        id: routeId,
        code: 'ORDERS',
        name: 'Orders',
        mode: 'passthrough',
        settings: {},
        inbound: [{ id: 'in', channelId: IN, unknownPartnerPolicy: 'accept', seq: 1 }],
        outbound: [{ id: 'out', channelId: OUT, mergePolicy: { kind: 'none' }, seq: 1 }],
      },
    ],
    translationRules: [],
    grammars: [
      {
        id: 'orders',
        editype: 'edifact',
        messageType: grammar.messageType,
        version: grammar.version,
        checksum: '',
        body: grammar as unknown as CompiledConfig['grammars'][number]['body'],
      },
    ],
    mappingBundles: [],
    codeLists: [],
    envelopeProfiles: [
      {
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
          // WP-838b: UNB S005 and UNG 0058 from the SecretStore.
          ...(passwords
            ? {
                recipientReferenceRef: 'partner/unb',
                recipientReferenceQualifier: 'AA',
                groups: {
                  sender: { id: 'GS' },
                  recipient: { id: 'GR' },
                  applicationPasswordRef: 'partner/ung',
                },
              }
            : {}),
        },
      },
    ],
    partners: [
      partner(id(0xe1), 'BUYER', 'SPURBUYER'),
      partner(id(0xe2), 'SUPPLIER', 'SPURSUPPLIER'),
    ],
    partnerGroups: [],
    channels: [channel(IN, 'in'), channel(OUT, 'out')],
  };
}

function record<T extends object>(port: string, target: T, calls: string[]): T {
  return new Proxy(target, {
    get(object, name) {
      const member: unknown = Reflect.get(object, name);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => {
        calls.push(`${port}.${String(name)}(${args.filter((a) => typeof a === 'string')[0]})`);
        return member.apply(object, args);
      };
    },
  });
}

async function world(options: { passwords?: boolean } = {}) {
  const snapshots = new MemoryConfigSnapshots();
  await snapshots.publish(T.acme, config(T.acme, ROUTE, options.passwords));
  await snapshots.publish(T.globex, config(T.globex, OTHER_ROUTE));
  const blobs = new MemoryBlobStore({ clock });
  const key = stagingKey(T.acme, 'sample', id(0x5a));
  await blobs.put(key, Buffer.from(ORDERS), {
    tenantId: T.acme,
    artifactId: id(0x5a),
    contentType: 'application/octet-stream',
  });
  // The real store, holding the profile's passwords: what a wiring mistake would hand the dry run.
  const realSecrets = new MemorySecretStore();
  await realSecrets.put('partner/unb', { password: 'S3CRETUNB' });
  await realSecrets.put('partner/ung', { password: 'S3CRETUNG' });
  const calls: string[] = [];
  const deps: DryRunDeps & { secrets: SecretStore } = {
    snapshots: record('snapshots', snapshots, calls),
    blobs: record('blobs', blobs, calls),
    secrets: record('secrets', realSecrets, calls),
    runtime: createQuickJsRuntime(),
    channelRegistry: apiChannelRegistry({
      ...offlineChannelClients,
      clock,
      localdir: true,
      destinations: { enforce: false, allowedNetworks: [] },
    }),
    clock,
  };
  return { deps, calls, key, blobs };
}

describe('WP-504c RoutesSource.dryRun', () => {
  it('WP-504 AC10 runs the sample through the route and reads only the snapshot and the sample', async () => {
    const { deps, calls, key } = await world();
    const result = await routeDryRun(deps, T.acme)(ROUTE, key);
    expect(result).toMatchObject({
      ok: { ok: true, documents: 1, issues: [], error: null },
    });
    const outputs = 'ok' in result ? result.ok.outputs : [];
    expect(outputs).toMatchObject([
      { editype: 'edifact', messageType: 'ORDERS_D96A', channelId: OUT, toPartnerId: id(0xe2) },
    ]);
    expect(outputs[0]?.preview).toContain("BGM+220+PO-1+9'");
    expect(outputs[0]?.preview).toMatch(/^UNB\+UNOC:3\+SPUR:ZZ\+DEMOBUYER:ZZ\+\d{6}:\d{4}\+1'/);
    // REQ-SEC-001: the principal's tenant only, and nothing but reads.
    expect(calls).toEqual([`blobs.get(${key})`, `snapshots.current(${T.acme})`]);
  });

  it('WP-504 AC11 tenant A cannot dry-run tenant B\u2019s route', async () => {
    const { deps, calls, key } = await world();
    expect(await routeDryRun(deps, T.acme)(OTHER_ROUTE, key)).toEqual({
      errors: [{ field: ['routeId'], code: 'NOT_FOUND', message: 'No active route has this id' }],
    });
    expect(calls.filter((c) => c.startsWith('snapshots'))).toEqual([
      `snapshots.current(${T.acme})`,
    ]);
  });

  it('WP-504c an upload key with nothing behind it is a user error on uploadKey', async () => {
    const { deps } = await world();
    const missing = stagingKey(T.acme, 'sample', id(0x5b));
    expect(await routeDryRun(deps, T.acme)(ROUTE, missing)).toMatchObject({
      errors: [{ field: ['uploadKey'], code: 'NOT_FOUND' }],
    });
  });

  it('WP-504c AC3 a sample that fails to parse is ok false with issues and an error', async () => {
    const { deps, blobs } = await world();
    const key = stagingKey(T.acme, 'sample', id(0x5c));
    const broken = ORDERS.replace("BGM+220+PO-1+9'", "BGM+220+PO-1+9+X+Y+Z+Q'");
    await blobs.put(key, Buffer.from(broken), {
      tenantId: T.acme,
      artifactId: id(0x5c),
      contentType: 'application/octet-stream',
    });
    const result = await routeDryRun(deps, T.acme)(ROUTE, key);
    if (!('ok' in result)) throw new Error('expected a result');
    expect(result.ok.ok).toBe(false);
    expect(result.ok.issues.length).toBeGreaterThan(0);
    expect(result.ok.issues[0]).toMatchObject({ severity: 'error', code: 'PARSE_STRUCTURE' });
    expect(result.ok.error).toMatchObject({
      code: 'PARSE_STRUCTURE',
      severity: 'error',
      retryable: false,
    });
  });

  it('REQ-CH-004 WP-838b AC2 AC3 envelope passwords in the preview are placeholders, never the stored values', async () => {
    const { deps, calls, key } = await world({ passwords: true });
    const result = await routeDryRun(deps, T.acme)(ROUTE, key);
    if (!('ok' in result)) throw new Error('expected a result');
    expect(result.ok).toMatchObject({ ok: true, error: null });
    const preview = result.ok.outputs[0]?.preview ?? '';
    expect(preview).toContain(`+1+${PLACEHOLDER_SECRET}:AA'UNG+`);
    expect(preview).toContain(`+${PLACEHOLDER_SECRET}'UNH`);
    expect(JSON.stringify(result)).not.toContain('S3CRET');
    // The real store is never read.
    expect(calls.filter((c) => c.startsWith('secrets'))).toEqual([]);
  });

  it('WP-504c AC6 two dry runs of one sample return the same result', async () => {
    const { deps, key } = await world();
    const dryRun = routeDryRun(deps, T.acme);
    expect(await dryRun(ROUTE, key)).toEqual(await dryRun(ROUTE, key));
  });
});
