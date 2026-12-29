import { createAdapters, TestClock } from '@spur/adapters-local';
import {
  createWebhookClient,
  DESTINATION_RANGES,
  type DestinationPolicy,
  type DestinationResolver,
  resolveChecked,
} from '@spur/channels';
import {
  SpurError,
  WEBHOOK_DELIVERY_LOG,
  type WebhookJob,
  webhookLogNamespace,
} from '@spur/domain';
import type { AdapterSet, CompiledWebhook, ReceivedJob } from '@spur/ports';
import { makeWebhookJob } from '@spur/ports/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWebhookHandler, WEBHOOK_TIMEOUT_MS, type WebhookDeps } from '../src/webhook.ts';
import { createWorker } from '../src/worker.ts';
import {
  channelRegistry,
  recordedJobs,
  recordingLog,
  TENANT as SEEDED_TENANT,
  seededAdapters,
  statuses,
} from './support.ts';
import { WebhookReceiver } from './webhook-receiver.ts';
import { signatureValues, verifyWebhook } from './webhook-verifier.ts';

const OFF: DestinationPolicy = { enforce: false, allowedNetworks: [] };
const ON: DestinationPolicy = { enforce: true, allowedNetworks: [] };
const JOB = makeWebhookJob(1);
const { tenantId: TENANT, subscriptionId: SUB } = JOB;
const REF = `webhook/${TENANT}/0190a000-0000-7000-8000-0000000000f1`;
const START = JOB.firstAttemptAt;

const subscription = (secretRef = REF): CompiledWebhook => ({
  id: SUB,
  name: 'ERP',
  events: ['sent'],
  includeTest: false,
  secretRef,
});

async function publish(adapters: AdapterSet, webhooks: CompiledWebhook[], version = 1) {
  await adapters.configSnapshots.publish(TENANT, {
    tenantId: TENANT,
    version,
    checksum: '',
    builtAt: START,
    alertRules: [],
    webhooks,
    routes: [],
    translationRules: [],
    grammars: [],
    mappingBundles: [],
    codeLists: [],
    envelopeProfiles: [],
    partners: [],
    partnerGroups: [],
    channels: [],
  });
}

interface World {
  clock: TestClock;
  adapters: AdapterSet;
  sent: { job: WebhookJob; delaySeconds: number | undefined }[];
  lines: ReturnType<typeof recordingLog>['lines'];
  run(job?: WebhookJob): Promise<string[]>;
  /** The delivery log entries, oldest first. */
  entries(): Promise<Record<string, unknown>[]>;
}

async function world(
  client: WebhookDeps['client'],
  value?: Record<string, string>,
  overrides: (adapters: AdapterSet) => Partial<WebhookDeps> = () => ({}),
) {
  const clock = new TestClock(START);
  const adapters = createAdapters('memory', {}, { clock });
  await publish(adapters, [subscription()]);
  if (value !== undefined) await adapters.secrets.put(REF, value);
  const sent: World['sent'] = [];
  const { log, lines } = recordingLog();
  const handler = createWebhookHandler({
    snapshots: adapters.configSnapshots,
    secrets: adapters.secrets,
    tracking: adapters.tracking,
    queue: {
      send: async (_queue, jobs, opts) => {
        for (const job of jobs)
          sent.push({ job: job as WebhookJob, delaySeconds: opts?.delaySeconds });
      },
    },
    clock,
    client,
    log,
    ...overrides(adapters),
  });
  const namespace = webhookLogNamespace(SUB);
  const w: World = {
    clock,
    adapters,
    sent,
    lines,
    run: (job = JOB) => handler([{ messageId: 'm1', receiveCount: 1, job }]),
    async entries() {
      const seq = await adapters.tracking.getState(TENANT, namespace, WEBHOOK_DELIVERY_LOG.seqKey);
      const found: Record<string, unknown>[] = [];
      for (let n = 1; n <= Number(seq?.value ?? 0); n++) {
        const entry = await adapters.tracking.getState(TENANT, namespace, `a.${n}`);
        if (entry !== null) found.push({ ...(entry.value as object), expiresAt: entry.expiresAt });
      }
      return found;
    },
  };
  return w;
}

const nowSeconds = (clock: TestClock) => Math.floor(clock.now().getTime() / 1000);

describe('WP-813 webhook delivery (REQ-API-016, REQ-SEC-017)', () => {
  let receiver: WebhookReceiver;
  let client: ReturnType<typeof createWebhookClient>;
  beforeEach(async () => {
    receiver = await new WebhookReceiver().start();
    client = createWebhookClient(OFF);
  });
  afterEach(async () => {
    await client.close();
    await receiver.close();
  });

  it('WP-813 AC1 REQ-SEC-017 the request carries the three headers and verifies; a changed byte or an old timestamp does not', async () => {
    const w = await world(client, { url: `${receiver.url}/hook`, secret: 'new-secret' });
    expect(await w.run()).toEqual([]);
    const request = receiver.seen[0];
    if (request === undefined) throw new Error('nothing delivered');
    expect(request.headers['spur-webhook-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(request.headers['spur-webhook-timestamp']).toBe(String(nowSeconds(w.clock)));
    expect(signatureValues(request.headers['spur-webhook-signature'])).toHaveLength(1);
    expect(JSON.parse(request.body.toString())).toEqual({ version: 1, events: JOB.events });
    const check = {
      headers: request.headers,
      secret: 'new-secret',
      nowSeconds: nowSeconds(w.clock),
    };
    expect(verifyWebhook({ ...check, body: request.body })).toBe(true);
    const changed = Buffer.from(request.body);
    changed[changed.length - 2] = (changed[changed.length - 2] ?? 0) ^ 1;
    expect(verifyWebhook({ ...check, body: changed })).toBe(false);
    expect(
      verifyWebhook({ ...check, body: request.body, nowSeconds: check.nowSeconds + 360 }),
    ).toBe(false);
    expect(verifyWebhook({ ...check, body: request.body, secret: 'other' })).toBe(false);
  });

  it('WP-813 AC1 every attempt of one job carries the same delivery id', async () => {
    receiver.replies = [{ status: 500 }];
    const w = await world(client, { url: `${receiver.url}/hook`, secret: 'new-secret' });
    await w.run();
    await w.run(w.sent[0]?.job);
    const ids = receiver.seen.map((r) => r.headers['spur-webhook-id']);
    expect(ids[0]).toBe(ids[1]);
  });

  it('WP-813 AC2 REQ-SEC-017 during a rotation the header holds two values, one per secret', async () => {
    const w = await world(client, {
      url: `${receiver.url}/hook`,
      secret: 'new-secret',
      previousSecret: 'old-secret',
      previousSecretEndsAt: '2026-12-30T09:00:00.000Z',
    });
    await w.run();
    const request = receiver.seen[0];
    if (request === undefined) throw new Error('nothing delivered');
    expect(signatureValues(request.headers['spur-webhook-signature'])).toHaveLength(2);
    for (const secret of ['new-secret', 'old-secret']) {
      expect(
        verifyWebhook({ ...request, secret, nowSeconds: nowSeconds(w.clock) }),
        `verifies with ${secret}`,
      ).toBe(true);
    }
  });

  it('WP-813 AC10 REQ-SEC-017 after the window only the new secret signs, though the old one is still stored', async () => {
    const w = await world(client, {
      url: `${receiver.url}/hook`,
      secret: 'new-secret',
      previousSecret: 'old-secret',
      previousSecretEndsAt: '2026-12-30T09:00:00.000Z',
    });
    w.clock.set('2026-12-30T09:00:00.000Z');
    await w.run();
    const request = receiver.seen[0];
    if (request === undefined) throw new Error('nothing delivered');
    expect(signatureValues(request.headers['spur-webhook-signature'])).toHaveLength(1);
    const now = nowSeconds(w.clock);
    expect(verifyWebhook({ ...request, secret: 'new-secret', nowSeconds: now })).toBe(true);
    expect(verifyWebhook({ ...request, secret: 'old-secret', nowSeconds: now })).toBe(false);
  });

  it('WP-813 AC3 REQ-SEC-012 every special-purpose range is refused at connect, logged refused, not retried', async () => {
    let address = '';
    const resolve: DestinationResolver = async () => [
      { address, family: address.includes(':') ? 6 : 4 },
    ];
    const enforced = createWebhookClient(ON, { resolve });
    const w = await world(enforced, { url: 'https://hooks.partner.test/x', secret: 's' });
    try {
      for (const range of DESTINATION_RANGES) {
        address = range.cidr.split('/')[0] ?? '';
        expect(await w.run(), range.cidr).toEqual([]);
      }
    } finally {
      await enforced.close();
    }
    const entries = await w.entries();
    expect(entries).toHaveLength(DESTINATION_RANGES.length);
    expect(new Set(entries.map((e) => e.outcome))).toEqual(new Set(['refused']));
    expect(w.sent).toEqual([]);
    const refused = w.lines.filter((l) => l.message === 'webhook.refused');
    expect(refused).toHaveLength(DESTINATION_RANGES.length);
    expect(JSON.stringify(w.lines)).not.toContain('hooks.partner.test');
  });

  it('WP-813 AC3 REQ-SEC-012 a name whose answer changes between check and connect is refused', async () => {
    let lookups = 0;
    const resolve: DestinationResolver = async () => {
      lookups += 1;
      return [{ address: lookups === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
    };
    await expect(resolveChecked(ON, 'hooks.partner.test', { resolve })).resolves.toHaveLength(1);
    const enforced = createWebhookClient(ON, { resolve });
    const w = await world(enforced, { url: 'https://hooks.partner.test/x', secret: 's' });
    await w.run();
    await enforced.close();
    expect(w.lines.find((l) => l.message === 'webhook.refused')).toMatchObject({
      reason: 'loopback',
    });
    expect(w.sent).toEqual([]);
  });

  it('WP-813 AC3 a 3xx answer is not followed and is retried', async () => {
    receiver.replies = [{ status: 302, headers: { location: `${receiver.url}/elsewhere` } }];
    const w = await world(client, { url: `${receiver.url}/hook`, secret: 's' });
    await w.run();
    expect(receiver.seen.map((r) => r.path)).toEqual(['/hook']);
    expect(await w.entries()).toMatchObject([{ status: 302, outcome: 'retrying' }]);
  });

  it('WP-813 AC4 a 500 is retried at 30 s doubling to 900 s, and the attempt after 24 hours is failed', async () => {
    receiver.fallback = 500;
    const w = await world(client, { url: `${receiver.url}/hook`, secret: 's' });
    const delays: number[] = [];
    let job: WebhookJob | undefined = JOB;
    while (job !== undefined) {
      // No message ever fails, so none reaches the DLQ.
      expect(await w.run(job)).toEqual([]);
      const next = w.sent.shift();
      job = next?.job;
      if (next !== undefined) {
        delays.push(next.delaySeconds ?? 0);
        w.clock.advanceSeconds(next.delaySeconds ?? 0);
      }
    }
    expect(delays.slice(0, 7)).toEqual([30, 60, 120, 240, 480, 900, 900]);
    const elapsed = delays.reduce((a, b) => a + b, 0);
    expect(elapsed).toBeGreaterThanOrEqual(24 * 3600);
    expect(elapsed - (delays.at(-1) ?? 0)).toBeLessThan(24 * 3600);
    const entries = await w.entries();
    expect(entries).toHaveLength(delays.length + 1);
    expect(entries.slice(0, -1).every((e) => e.outcome === 'retrying')).toBe(true);
    expect(entries.at(-1)).toMatchObject({
      outcome: 'failed',
      status: 500,
      attempt: delays.length,
    });
    expect(receiver.seen).toHaveLength(delays.length + 1);
  });

  it('WP-813 AC5 the timeout is 5 seconds; no response body is stored or logged', async () => {
    receiver.replies = [{ status: 500, body: 'secret text from the remote' }];
    const timeouts: number[] = [];
    const recording: WebhookDeps['client'] = {
      postSigned: (url, body, headers, timeoutMs) => {
        timeouts.push(timeoutMs);
        return client.postSigned(url, body, headers, timeoutMs);
      },
    };
    const w = await world(recording, { url: `${receiver.url}/hook`, secret: 's' });
    await w.run();
    expect(timeouts).toEqual([WEBHOOK_TIMEOUT_MS]);
    expect(WEBHOOK_TIMEOUT_MS).toBe(5_000);
    const stored = JSON.stringify([await w.entries(), w.lines]);
    expect(stored).not.toContain('secret text');
    expect(stored).not.toContain(receiver.url);
  });

  it('WP-813 AC5 a receiver that does not answer is recorded without a status and retried', async () => {
    const silent: WebhookDeps['client'] = {
      postSigned: () => client.postSigned('http://127.0.0.1:1/x', '', {}, 50),
    };
    const w = await world(silent, { url: `${receiver.url}/hook`, secret: 's' });
    await w.run();
    expect(await w.entries()).toMatchObject([
      { status: null, outcome: 'retrying', error: 'CHANNEL_UNREACHABLE' },
    ]);
    expect(w.sent).toHaveLength(1);
  });

  it('WP-813 AC6 each attempt is one log entry with status and outcome, kept 7 days', async () => {
    const w = await world(client, { url: `${receiver.url}/hook`, secret: 's' });
    await w.run();
    const expires = new Date(Date.parse(START) + 7 * 24 * 3600 * 1000).toISOString();
    expect(await w.entries()).toEqual([
      expect.objectContaining({
        attempt: 0,
        events: 1,
        status: 200,
        outcome: 'delivered',
        error: null,
        at: START,
        expiresAt: expires,
      }),
    ]);
  });

  it('WP-813 AC11 a ref that holds no URL yet is not POSTed, not retried, and the drop names no URL', async () => {
    const w = await world(client, { secret: 's' });
    expect(await w.run()).toEqual([]);
    expect(receiver.seen).toEqual([]);
    expect(w.sent).toEqual([]);
    expect(await w.entries()).toEqual([]);
    expect(w.lines).toMatchObject([
      { level: 'warn', message: 'webhook.dropped', subscriptionId: SUB, reason: 'no-url' },
    ]);
    expect(JSON.stringify(w.lines)).not.toMatch(/http|webhook\//);
  });

  it('WP-813 a subscription gone from the snapshot, or one without a secret, is dropped', async () => {
    const w = await world(client, { url: `${receiver.url}/hook` });
    await w.run();
    await publish(w.adapters, [], 2);
    await w.run();
    expect(w.lines.map((l) => l.reason)).toEqual(['no-secret', 'subscription-gone']);
    expect(receiver.seen).toEqual([]);
    expect(w.sent).toEqual([]);
  });

  it('WP-813 AC12 a snapshot naming a deleted ref is retried, and delivered once a readable ref is published', async () => {
    const w = await world(client);
    expect(await w.run()).toEqual([]);
    expect(await w.entries()).toMatchObject([
      { outcome: 'retrying', status: null, error: 'NOT_FOUND' },
    ]);
    expect(w.sent).toMatchObject([{ job: { attempt: 1 }, delaySeconds: 30 }]);
    const fresh = `webhook/${TENANT}/0190a000-0000-7000-8000-0000000000f2`;
    await w.adapters.secrets.put(fresh, { url: `${receiver.url}/hook`, secret: 's' });
    await publish(w.adapters, [subscription(fresh)], 2);
    w.clock.advanceSeconds(30);
    await w.run(w.sent[0]?.job);
    expect(receiver.seen).toHaveLength(1);
    expect((await w.entries()).map((e) => e.outcome)).toEqual(['retrying', 'delivered']);
  });

  it('WP-813 AC2 one millisecond before the window ends both secrets still sign', async () => {
    const w = await world(client, {
      url: `${receiver.url}/hook`,
      secret: 'new-secret',
      previousSecret: 'old-secret',
      previousSecretEndsAt: '2026-12-30T09:00:00.000Z',
    });
    w.clock.set('2026-12-30T08:59:59.999Z');
    await w.run();
    expect(signatureValues(receiver.seen[0]?.headers['spur-webhook-signature'])).toHaveLength(2);
  });

  it.each([
    ['the SecretStore', { secrets: true }],
    ['the retry send', { queue: true }],
  ])(
    'WP-813 a failure of %s fails the message, logged with its error code only',
    async (_what, failing) => {
      receiver.replies = [{ status: 500 }];
      const leak = new SpurError('INTERNAL', `down: ${receiver.url}/hook new-secret`);
      const w = await world(client, { url: `${receiver.url}/hook`, secret: 'new-secret' }, () => ({
        ...('secrets' in failing ? { secrets: { get: () => Promise.reject(leak) } } : {}),
        ...('queue' in failing ? { queue: { send: () => Promise.reject(leak) } } : {}),
      }));
      // The message id comes back, so SQS redelivers it and, after five receives, moves it to the DLQ.
      expect(await w.run()).toEqual(['m1']);
      expect(w.lines.filter((l) => l.message === 'webhook.job_failed')).toEqual([
        {
          level: 'error',
          message: 'webhook.job_failed',
          queue: 'webhook',
          messageId: 'm1',
          tenantId: TENANT,
          subscriptionId: SUB,
          errorCode: 'INTERNAL',
        },
      ]);
      expect(JSON.stringify(w.lines)).not.toMatch(/new-secret|127\.0\.0\.1|down:/);
    },
  );

  it('WP-813 a failed delivery log write is logged and the message still succeeds', async () => {
    const w = await world(client, { url: `${receiver.url}/hook`, secret: 's' }, (adapters) => ({
      tracking: {
        incrementState: () => Promise.reject(new SpurError('INTERNAL', 'table down')),
        putState: adapters.tracking.putState.bind(adapters.tracking),
      },
    }));
    expect(await w.run()).toEqual([]);
    expect(receiver.seen).toHaveLength(1);
    expect(w.lines.map((l) => l.message)).toEqual(['webhook.log_failed', 'webhook.delivered']);
    expect(w.lines[0]).toEqual({
      level: 'error',
      message: 'webhook.log_failed',
      tenantId: TENANT,
      subscriptionId: SUB,
      errorCode: 'INTERNAL',
    });
  });

  it('WP-813 a message that is not a webhook job is logged and acknowledged', async () => {
    const w = await world(client);
    const { events: _e, type: _t, subscriptionId: _s, ...rest } = JOB;
    const doc = {
      ...rest,
      artifactId: TENANT,
      stage: 'received',
      runId: TENANT,
      traceparent: '00-1-2-01',
    };
    expect(await w.run(doc as unknown as WebhookJob)).toEqual([]);
    expect(w.lines).toMatchObject([{ level: 'error', message: 'job.invalid', queue: 'webhook' }]);
  });
});

describe('WP-813 the webhook queue in the worker', () => {
  it('REQ-API-016 WP-812 the worker serves the webhook queue without the engine warning', async () => {
    const { log, lines } = recordingLog();
    const worker = createWorker(await seededAdapters(), { channels: channelRegistry(), log });
    expect(Object.keys(worker)).toContain('webhook');
    expect(lines.filter((l) => l.message === 'engine.queue_without_handler')).toEqual([]);
  });

  it('WP-813 AC7 a receiver that never answers does not hold up another queue', async () => {
    const adapters = await seededAdapters();
    await adapters.secrets.put(REF, { url: 'https://hooks.partner.test/x', secret: 's' });
    await adapters.configSnapshots.publish(SEEDED_TENANT, {
      ...(await adapters.configSnapshots.current(SEEDED_TENANT)),
      webhooks: [subscription()],
    });
    let posts = 0;
    const hanging: WebhookDeps['client'] = {
      postSigned: () => {
        posts += 1;
        return new Promise(() => {});
      },
    };
    const { log } = recordingLog();
    const worker = createWorker(adapters, {
      channels: channelRegistry(),
      log,
      webhookClient: hanging,
      stages: [{ queue: 'process', stage: 'received', run: async () => ({}) }],
    });
    const job = { ...JOB, tenantId: SEEDED_TENANT };
    void worker.webhook([{ messageId: 'w1', receiveCount: 1, job } as ReceivedJob]);
    expect(await worker.process(recordedJobs())).toEqual([]);
    expect(new Set(await statuses(adapters))).not.toContain('queued');
    await expect.poll(() => posts).toBe(1);
  });
});
