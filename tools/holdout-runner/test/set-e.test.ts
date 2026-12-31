import {
  createWebhookClient,
  destinationPolicyFor,
  WEBHOOK_HEADERS,
  webhookSignedHeaders,
} from '@spur/channels';
import { startSimulatorService } from '@spur/partner-simulator/src/service.ts';
import { WebhookInbox } from '@spur/partner-simulator/src/webhook.ts';
import { describe, expect, it, onTestFinished } from 'vitest';
import { cannotRun } from '../src/capabilities.ts';
import { unsupported } from '../src/features.ts';
import {
  createLocalTarget,
  type LocalTargetOptions,
  type WorkerArtifact,
} from '../src/local/target.ts';
import type { TwinDriver } from '../src/local/twins/driver.ts';
import { loadScenarios, UsageError } from '../src/manifest.ts';
import { buildReport, formatReport, GATES } from '../src/report.ts';
import { runScenario } from '../src/runner.ts';
import { verifySignature } from '../src/webhooks.ts';
import { OUTPUT, SECRET_PAYLOAD, tempRoot, v2, writeScenario } from './helpers.ts';

// WP-837 (CR-093 sections 1 to 4): set E manifests with webhook subscriptions, `expect.webhooks`
// and `sync` steps. The stack is the local target over a fake GraphQL API and a fake worker; the
// webhook twin is the partner simulator's receiver on a random port, and the product's deliveries
// are signed and posted by the product's own webhook client (`@spur/channels`, Q-962).

const TENANT = '3c1f2a4b-5d6e-4f70-8a91-b2c3d4e5f601';
const IN_ID = '4d2e3f5a-6b7c-4d8e-9fa0-b1c2d3e4f502';
const FILE_ID = '5e3f4a6b-7c8d-4e9f-a0b1-c2d3e4f5a603';
const DOC_ID = '6f4a5b7c-8d9e-4fa0-b1c2-d3e4f5a6b704';
const PARTNER_ID = '7a5b6c8d-9eaf-40b1-c2d3-e4f5a6b7c805';
const SUB_ID = '8b6c7d9e-afb0-41c2-d3e4-f5a6b7c8d906';
const SECRET = 'whsec-holdout-secret-9d41c7e2a0b3';
const PARTNER_REF = 'PO-REF-SECRET-55';

interface Calls {
  ops: { op: string; variables: Record<string, unknown> }[];
  url?: string;
}

type Delivery = 'signed' | 'changed' | 'none';

const event = (type: string, artifactId: string, kind: string, direction: string) => ({
  id: crypto.randomUUID(),
  type,
  at: '2026-12-30T10:00:00.000Z',
  artifactId,
  kind,
  direction,
  messageType: 'ORDERS',
  businessRef: PARTNER_REF,
  stage: 'sent',
  status: 'ok',
  ackState: 'none',
  test: false,
});

/** The partner simulator's service on a random port: its receiver is the webhook twin. */
async function simulator(): Promise<string> {
  const s = await startSimulatorService({
    host: '127.0.0.1',
    port: 0,
    personas: [],
    webhooks: new WebhookInbox(),
    context: () => {
      throw new Error('no persona runs here');
    },
  });
  onTestFinished(() => s.close());
  return `http://127.0.0.1:${s.port}`;
}

/** A local target whose product, on a drop, posts the three events of AC1 to the webhook URL. */
async function stack(
  options: {
    delivery?: Delivery;
    sync?: (url: string, init?: RequestInit) => Response;
    failOn?: string;
  } = {},
) {
  const twin = await simulator();
  const calls: Calls = { ops: [] };
  const artifacts: WorkerArtifact[] = [];
  const client = createWebhookClient(destinationPolicyFor('local', []));
  onTestFinished(() => client.close());
  const deliver = async () => {
    const delivery = options.delivery ?? 'signed';
    if (delivery === 'none' || calls.url === undefined) return;
    const body = JSON.stringify({
      version: 1,
      events: [
        event('received', FILE_ID, 'file', 'in'),
        event('translated', DOC_ID, 'document', 'out'),
        event('sent', DOC_ID, 'document', 'out'),
      ],
    });
    const at = Math.floor(Date.now() / 1000);
    const headers = webhookSignedHeaders('delivery-1', at, body, [SECRET]);
    const sent = delivery === 'changed' ? body.replace('"ORDERS"', '"INVOIC"') : body;
    await client.postSigned(calls.url, sent, headers, 5000);
  };
  const driver: TwinDriver = {
    needsSecret: false,
    claimKey: () => 'fake-in',
    prepare: async () => {},
    async drop(_channel, _secrets, name) {
      artifacts.push(
        {
          id: FILE_ID,
          kind: 'file',
          direction: 'in',
          stage: 'received',
          status: 'ok',
          ackState: 'none',
          filename: name,
        } as WorkerArtifact,
        {
          id: DOC_ID,
          kind: 'document',
          direction: 'out',
          stage: 'sent',
          status: 'ok',
          ackState: 'none',
          messageType: 'ORDERS',
        } as WorkerArtifact,
      );
      await deliver();
    },
    list: async () => [],
    clean: async () => {},
    close: async () => {},
  };
  const graphql: Record<string, (v: Record<string, unknown>) => unknown> = {
    HoldoutUpload: () => ({
      createUpload: { uploadKey: 'k', url: 'http://blobs.test/put', headers: {} },
    }),
    HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h' } }),
    HoldoutApply: () => ({ applyConfigImport: { run: { id: 'r', status: 'OK' }, errors: [] } }),
    HoldoutChannels: () => ({
      channels: [{ id: IN_ID, code: 'in', direction: 'IN', type: 'fake', settings: {} }],
    }),
    HoldoutPartners: () => ({
      partners: {
        pageInfo: { hasNextPage: false, endCursor: null },
        edges: [{ node: { id: PARTNER_ID, code: 'retailco' } }],
      },
    }),
    HoldoutWebhookCreate: () => ({
      upsertWebhookSubscription: { subscription: { id: SUB_ID }, errors: [] },
    }),
    HoldoutWebhookUrl: (v) => {
      calls.url = String(v.url);
      return { setWebhookUrl: { subscription: { id: SUB_ID }, errors: [] } };
    },
    HoldoutWebhookSecret: () => ({ rotateWebhookSecret: { secret: SECRET, errors: [] } }),
    HoldoutWebhookDelete: () => ({
      deleteWebhookSubscription: { deletedId: SUB_ID, errors: [] },
    }),
  };
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === 'http://blobs.test/put') return new Response(null, { status: 200 });
    if (url.startsWith('http://api.test/sync/')) {
      calls.ops.push({ op: `sync ${url}`, variables: {} });
      return options.sync?.(url, init) ?? Response.json({}, { status: 500 });
    }
    if (url === 'http://api.test/graphql') {
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
      calls.ops.push({ op, variables });
      if (op === options.failOn) return Response.json({ errors: [{ extensions: { code: 'X' } }] });
      return Response.json({ data: graphql[op]?.(variables) });
    }
    return fetch(url, init);
  };
  const local: LocalTargetOptions = {
    apiUrl: 'http://api.test/graphql',
    fetch: fetchFn,
    createTenant: async () => ({
      tenantId: TENANT,
      key: 'spur_admin_key',
      keys: { developer: 'spur_dev_key', operator: 'spur_op_key', viewer: 'spur_view_key' },
      slug: 'holdout-3c1f2a4b',
    }),
    startWorker: async () => ({ stop: async () => {}, artifacts: async () => artifacts }),
    twins: { fake: () => driver },
    webhookTwinUrl: twin,
  };
  return { target: createLocalTarget(local), calls, twin };
}

const webhooks = [
  { name: 'erp', events: ['received', 'translated', 'sent'], partnerCodes: ['retailco'] },
];
const threeEvents = [
  { subscription: 'erp', match: { event: 'received', kind: 'file', filename: 'orders.edi' } },
  { subscription: 'erp', match: { event: 'translated', direction: 'out' }, count: 1 },
  { subscription: 'erp', match: { event: 'sent', messageType: 'ORDERS' }, count: 1 },
];
const reports: string[] = [];

async function run(
  t: ReturnType<typeof createLocalTarget>,
  over: Record<string, unknown>,
  files: Record<string, string> = {},
) {
  const root = await tempRoot();
  await writeScenario(
    root,
    'set-e',
    v2({
      set: 'E',
      description: 'Synthetic: webhook events for one inbound file.',
      expect: {},
      ...over,
    }),
    files,
  );
  const [scenario] = await loadScenarios(root);
  const result = await runScenario(t, scenario as never, { pollMs: 10 });
  await t.close();
  const text = `${JSON.stringify(result)}\n${formatReport(buildReport([result], 'local'))}`;
  reports.push(text);
  return { result, text };
}

describe('WP-837 set E manifests (CR-093 sections 1 to 4)', () => {
  it('WP-837 CR-093 set E loads in format 2, is refused in format 1, and has the G7 gate', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'ok', v2({ set: 'E', webhooks, expect: { webhooks: threeEvents } }));
    const [scenario] = await loadScenarios(root, 'E');
    expect(scenario?.set).toBe('E');
    expect(unsupported(scenario?.manifest as never)).toEqual([]);
    expect(GATES.E).toEqual({ gate: 'G7', critical: 100, overall: 95 });
    const old = await tempRoot();
    await writeScenario(old, 'old', { set: 'E' });
    await expect(loadScenarios(old, 'E')).rejects.toThrow(/invalid manifest \(set\)/);
  });

  it('WP-837 CR-093 refuses a webhook expectation naming no subscription, a duplicate name, a literal id and a sync step without its grammar or route', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [
        { webhooks, expect: { webhooks: [{ subscription: 'crm', match: { event: 'sent' } }] } },
        /expect\.webhooks\.0\.subscription: names no webhook of the manifest/,
      ],
      [{ webhooks: [...webhooks, ...webhooks] }, /webhooks\.1\.name: duplicate webhook name/],
      [
        {
          webhooks,
          expect: { webhooks: [{ subscription: 'erp', match: { event: 'sent', id: 'x' } }] },
        },
        /expect\.webhooks\.0\.match\.id: id takes a captured value only/,
      ],
      [
        { steps: [{ do: 'sync', endpoint: 'validate', file: 'inbound/orders.edi' }] },
        /steps\.0\.grammar: the validate endpoint needs grammar/,
      ],
      [
        {
          steps: [
            { do: 'sync', endpoint: 'translate', file: 'inbound/orders.edi', grammar: 'ORDERS' },
          ],
        },
        /steps\.0\.route: the translate endpoint needs route.*steps\.0\.grammar: the translate endpoint takes no grammar/,
      ],
    ];
    for (const [over, message] of cases) {
      const root = await tempRoot();
      await writeScenario(root, 'bad', v2({ set: 'E', ...over }));
      const error = await loadScenarios(root).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toMatch(message);
    }
  });

  it('WP-837 the mcp step and tenantSettings of CR-093 section 5 load but wait for WP-837b', async () => {
    const root = await tempRoot();
    await writeScenario(
      root,
      'mcp',
      v2({
        set: 'E',
        tenantSettings: { mcpPayloadAccess: true },
        steps: [{ do: 'mcp', tool: 'list_errors', as: 'operator', expect: { noPayload: true } }],
      }),
    );
    const [scenario] = await loadScenarios(root);
    expect(unsupported(scenario?.manifest as never)).toEqual(['step mcp', 'tenantSettings']);
  });

  it('WP-837 a target without a webhook twin refuses webhooks before setup', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'hooks', v2({ set: 'E', webhooks }));
    const [scenario] = await loadScenarios(root);
    const reasons = await cannotRun(scenario as never, [], {
      kind: 'aws',
      profile: { kind: 'aws', twins: {}, values: {} },
    });
    expect(reasons).toEqual(['webhooks: the aws target has no webhook twin']);
  });
});

describe('WP-837 webhook subscriptions and expect.webhooks', () => {
  it('REQ-API-016 REQ-SEC-017 AC1 one inbound file gives received, translated and sent events, signed, matched by expect.webhooks', async () => {
    const { target, calls, twin } = await stack();
    const { result } = await run(target, { webhooks, expect: { webhooks: threeEvents } });
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    const create = calls.ops.find((o) => o.op === 'HoldoutWebhookCreate');
    expect(create?.variables).toEqual({
      input: {
        name: 'erp',
        events: ['RECEIVED', 'TRANSLATED', 'SENT'],
        partnerIds: [PARTNER_ID],
      },
    });
    // The subscription points at the scenario's own path on the webhook twin.
    expect(calls.url?.startsWith(`${twin}/event-webhooks/`)).toBe(true);
    const ops = calls.ops.map((o) => o.op);
    expect(ops.indexOf('HoldoutWebhookSecret')).toBeLessThan(ops.indexOf('HoldoutWebhookDelete'));
  });

  it('REQ-SEC-017 AC1 an event count that does not hold fails naming subscription, event type and counts only', async () => {
    const { target } = await stack();
    const { result } = await run(target, {
      webhooks,
      timeBudgetSeconds: 0.3,
      expect: {
        webhooks: [{ subscription: 'erp', match: { event: 'sent', businessRef: 'x' }, count: 2 }],
      },
    });
    expect(result.passed).toBe(false);
    expect(result.symptoms).toEqual([
      'expect.webhooks 1 (subscription erp, event sent): expected 2 matches, got 0 within 0.3 s',
    ]);
  });

  it('REQ-SEC-017 AC2 a request with a changed body fails the scenario naming the subscription and event types only', async () => {
    const { target } = await stack({ delivery: 'changed' });
    const { result } = await run(target, { webhooks, expect: { webhooks: threeEvents } });
    expect(result.passed).toBe(false);
    expect(result.symptoms).toEqual([
      'webhook subscription erp: a request with events received, translated, sent does not verify',
    ]);
  });

  it('REQ-SEC-017 AC4 subscriptions are deleted when the scenario ends, after a pass and after a failure', async () => {
    for (const delivery of ['signed', 'none'] as const) {
      const { target, calls } = await stack({ delivery });
      const { result } = await run(target, {
        webhooks,
        timeBudgetSeconds: 0.3,
        expect: { webhooks: threeEvents },
      });
      expect(result.passed).toBe(delivery === 'signed');
      expect(calls.ops.filter((o) => o.op === 'HoldoutWebhookDelete')).toEqual([
        { op: 'HoldoutWebhookDelete', variables: { id: SUB_ID } },
      ]);
    }
  });

  it('REQ-SEC-017 AC4 a subscription made before a setup failure is deleted too', async () => {
    const { target, calls } = await stack({ failOn: 'HoldoutWebhookSecret' });
    const { result } = await run(target, { webhooks, expect: { webhooks: threeEvents } });
    expect(result.symptoms).toEqual(['setup failed: webhook erp: HoldoutWebhookSecret failed (X)']);
    expect(calls.ops.filter((o) => o.op === 'HoldoutWebhookDelete')).toHaveLength(1);
    expect(calls.ops.some((o) => o.op === 'HoldoutChannels')).toBe(true);
  });

  it('REQ-SEC-017 AC4 a partner code the tenant lacks fails the setup; a delete that fails is listed as clean-up', async () => {
    const first = await stack();
    const { result } = await run(first.target, {
      webhooks: [{ name: 'erp', events: ['sent'], partnerCodes: ['bigbox'] }],
    });
    expect(result.symptoms).toEqual([
      'setup failed: webhook erp: a partner code names no partner of the tenant',
    ]);
    const second = await stack({ failOn: 'HoldoutWebhookDelete' });
    const done = await run(second.target, { webhooks, expect: { webhooks: threeEvents } });
    expect(done.result).toMatchObject({
      passed: true,
      cleanup: ['webhook subscriptions not deleted: 1'],
    });
  });

  it('REQ-SEC-017 the verifier takes either v1 value, and refuses a changed body, another secret and an old timestamp', () => {
    const body = '{"version":1,"events":[]}';
    const at = 1_800_000_000;
    const headers = (secrets: string[], ts = at) =>
      Object.fromEntries(
        Object.entries(webhookSignedHeaders('d-1', ts, body, secrets)).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      );
    const request = (h: Record<string, string>, b = body, receivedAt = at * 1000) => ({
      headers: h,
      body: Buffer.from(b),
      receivedAt,
    });
    expect(verifySignature(request(headers(['new', SECRET])), SECRET)).toBe(true);
    expect(verifySignature(request(headers([SECRET]), `${body} `), SECRET)).toBe(false);
    expect(verifySignature(request(headers(['other'])), SECRET)).toBe(false);
    expect(verifySignature(request(headers([SECRET]), body, (at + 301) * 1000), SECRET)).toBe(
      false,
    );
    const missing = headers([SECRET]);
    delete missing[WEBHOOK_HEADERS.signature.toLowerCase()];
    expect(verifySignature(request(missing), SECRET)).toBe(false);
  });
});

describe('WP-837 sync steps', () => {
  const issues = (codes: string[]) =>
    Response.json({
      ok: codes.length === 0,
      documents: 1,
      issues: codes.map((code) => ({ code, severity: 'error', message: SECRET_PAYLOAD })),
    });

  it('REQ-API-015 AC3 a validate step passes on equal issue codes and calls the endpoint with the role key, grammar and body', async () => {
    let seen: { url: string; auth: string | null; body: string } | undefined;
    const { target, calls } = await stack({
      sync: (url, init) => {
        seen = {
          url,
          auth: new Headers(init?.headers).get('authorization'),
          body: Buffer.from(init?.body as Uint8Array).toString('utf8'),
        };
        return issues(['SEGMENT_UNKNOWN', 'FIELD_REQUIRED']);
      },
    });
    const { result } = await run(target, {
      steps: [
        {
          do: 'sync',
          endpoint: 'validate',
          file: 'inbound/orders.edi',
          grammar: 'ORDERS',
          expect: { issues: [{ code: 'FIELD_REQUIRED' }, { code: 'SEGMENT_UNKNOWN' }] },
        },
      ],
    });
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    expect(seen?.url).toBe('http://api.test/sync/holdout-3c1f2a4b/validate?grammar=ORDERS');
    expect(seen?.auth).toBe('Bearer spur_dev_key');
    expect(seen?.body).toContain(SECRET_PAYLOAD);
    expect(calls.ops.some((o) => o.op === 'HoldoutWebhookCreate')).toBe(false);
  });

  it('REQ-API-015 AC3 other issue codes, and another status, fail with codes and statuses only', async () => {
    const step = {
      do: 'sync',
      endpoint: 'validate',
      file: 'inbound/orders.edi',
      grammar: 'ORDERS',
      expect: { issues: [] },
    };
    const first = await stack({ sync: () => issues(['SEGMENT_UNKNOWN']) });
    expect((await run(first.target, { steps: [step] })).result.symptoms[0]).toBe(
      'step 1 (sync): validate issue codes SEGMENT_UNKNOWN, expected none',
    );
    const second = await stack({
      sync: () => Response.json({ code: 'FORBIDDEN', message: SECRET_PAYLOAD }, { status: 403 }),
    });
    const { result } = await run(second.target, { steps: [{ ...step, as: 'viewer' }] });
    expect(result.symptoms[0]).toBe(
      'step 1 (sync): validate answered 403 (FORBIDDEN), expected 200',
    );
  });

  it('REQ-API-015 AC3 a translate step compares outputs with the format 1 compare rules', async () => {
    const answer =
      (body: string, encoding = 'utf8') =>
      () =>
        Response.json({
          ok: true,
          documents: 1,
          issues: [],
          outputs: [{ editype: 'json', messageType: 'ORDERS', contentType: 'x', encoding, body }],
          placeholders: true,
        });
    const step = (compare: string) => ({
      do: 'sync',
      endpoint: 'translate',
      file: 'inbound/orders.edi',
      route: 'orders-route',
      as: 'operator',
      expect: { issues: [], outputs: [{ file: 'expected/order.json', compare }] },
    });
    const reordered = JSON.stringify(
      Object.fromEntries(Object.entries(JSON.parse(OUTPUT)).reverse()),
    );
    const ok = await stack({ sync: answer(reordered) });
    expect((await run(ok.target, { steps: [step('semantic')] })).result.passed).toBe(true);
    const b64 = await stack({ sync: answer(Buffer.from(OUTPUT).toString('base64'), 'base64') });
    expect((await run(b64.target, { steps: [step('byte')] })).result.passed).toBe(true);
    const bad = await stack({ sync: answer(reordered) });
    expect((await run(bad.target, { steps: [step('byte')] })).result.symptoms[0]).toBe(
      'step 1 (sync): translate output for expected file 1 differs (byte compare)',
    );
    const none = await stack({ sync: answer('{}') });
    const two = { ...step('semantic') };
    two.expect = { issues: [], outputs: [...two.expect.outputs, ...two.expect.outputs] };
    expect((await run(none.target, { steps: [two] })).result.symptoms[0]).toBe(
      'step 1 (sync): translate returned 1 output, expected 2',
    );
  });

  it('REQ-API-015 AC3 no report line holds a secret, a body or an issue message', () => {
    for (const text of reports) {
      for (const leak of [SECRET, SECRET_PAYLOAD, PARTNER_REF, 'event-webhooks', '127.0.0.1']) {
        expect(text).not.toContain(leak);
      }
    }
  });
});
