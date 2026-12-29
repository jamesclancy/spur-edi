import { randomUUID } from 'node:crypto';
import { MemoryConfigSnapshots, MemorySearchIndex, TestClock } from '@spur/adapters-local';
import {
  jobMessageSchema,
  SpurError,
  WEBHOOK_EVENT_LIMITS,
  WEBHOOK_JOB_LIMITS,
  type WebhookEvent,
  type WebhookJob,
  webhookEventId,
} from '@spur/domain';
import type { Artifact, CompiledConfig, CompiledWebhook, Job, QueueName } from '@spur/ports';
import { makeConfig } from '@spur/ports/contract';
import type { TrackingChangeRecord } from '@spur/search';
import { keys } from '@spur/tracking';
import { describe, expect, it } from 'vitest';
import { createStreamsHandler } from '../src/streams.ts';
import {
  batchEvents,
  createWebhookEmitter,
  type WebhookDeps,
  webhookEventsOf,
} from '../src/webhooks.ts';
import { artifactItem, streamRecord, TENANT_A, TENANT_B, WINDOW } from './support.ts';

const NOW = '2026-11-20T10:01:00.000Z';
const P = '0190a000-0000-7000-8000-0000000000c1';
const Q = '0190a000-0000-7000-8000-0000000000c2';
const SUB_1 = '0190a000-0000-7000-8000-0000000000d1';
const SUB_2 = '0190a000-0000-7000-8000-0000000000d2';
const PAYLOAD = 'UNB+UNOA:3+SECRET-PAYLOAD-TEXT';

const sub = (id: string, over: Partial<CompiledWebhook> = {}): CompiledWebhook => ({
  id,
  name: `hook ${id.slice(-2)}`,
  events: ['received', 'translated', 'sent', 'acknowledged', 'failed'],
  includeTest: false,
  secretRef: `webhook/${TENANT_A}/${id}`,
  ...over,
});

function configOf(
  tenantId: string,
  webhooks: CompiledWebhook[],
  codes: [string, string] = ['ACME', 'GLOBEX'],
): CompiledConfig {
  const base = makeConfig(tenantId, `sum-${randomUUID()}`);
  const partner = (id: string, code: string) => ({
    id,
    code,
    name: code,
    identifiers: [],
    groupIds: [],
    settings: {},
  });
  return {
    ...base,
    partners: [partner(P, codes[0]), partner(Q, codes[1])] as unknown as CompiledConfig['partners'],
    webhooks,
  };
}

/** A change of one artifact from `before` to `after`; no `before` is an insert. */
function change(
  tenantId: string,
  after: Partial<Artifact>,
  before?: Partial<Artifact>,
): TrackingChangeRecord & { sequenceNumber: string } {
  const id = after.id ?? randomUUID();
  const newImage = artifactItem(tenantId, { id, updatedAt: NOW, ...after });
  const record = { keys: keys.artifact(tenantId, id), newImage, sequenceNumber: randomUUID() };
  if (before === undefined) return { ...record, eventName: 'INSERT' };
  const oldImage = artifactItem(tenantId, { id, ...before });
  return { ...record, eventName: 'MODIFY', oldImage };
}

const failing = (over: Partial<Artifact> = {}) =>
  [
    { status: 'error', fromPartnerId: P, messageType: '850', ...over },
    { status: 'processing', fromPartnerId: P, messageType: '850', ...over },
  ] as const;

interface Sent {
  queue: QueueName;
  jobs: WebhookJob[];
}

function setup(
  webhooks: Record<string, CompiledWebhook[]>,
  sendFails?: (job: Job) => boolean,
  codes?: [string, string],
) {
  const config = new MemoryConfigSnapshots();
  const sent: Sent[] = [];
  const lines: Record<string, unknown>[] = [];
  const metrics: [string, number][] = [];
  const log = (level: string) => (message: string, data?: Record<string, unknown>) =>
    void lines.push({ level, message, ...data });
  const deps: WebhookDeps = {
    config,
    queue: {
      async send(queue, jobs) {
        // Every job must pass the queue adapters' validation (REQ-ENG-002).
        for (const job of jobs) jobMessageSchema.parse(job);
        if (jobs.some((j) => sendFails?.(j) === true)) {
          throw new SpurError('CHANNEL_UNREACHABLE', 'queue down');
        }
        sent.push({ queue, jobs: jobs as WebhookJob[] });
      },
    },
    clock: new TestClock(NOW),
    metrics: { emit: (name, value) => void metrics.push([name, value]) },
    logger: { warn: log('warn'), error: log('error') },
  };
  const ready = Promise.all(
    Object.entries(webhooks).map(([tenantId, subs]) =>
      config.publish(tenantId, configOf(tenantId, subs, codes)),
    ),
  );
  const emit = createWebhookEmitter(deps);
  return {
    sent,
    lines,
    metrics,
    deps,
    emit: async (records: readonly (TrackingChangeRecord & { sequenceNumber: string })[]) => {
      await ready;
      return emit(records);
    },
  };
}

const allJobs = (sent: Sent[]) => sent.flatMap((s) => s.jobs);
const allEvents = (sent: Sent[]) => allJobs(sent).flatMap((j) => j.events);

describe('WP-812 AC1 batching per subscription (REQ-ENG-009, section 8)', () => {
  it('REQ-ENG-009 AC1 1,000 matching changes for one subscription give 5 jobs, not 1,000', async () => {
    const { sent, emit } = setup({ [TENANT_A]: [sub(SUB_1)] });
    const records = Array.from({ length: 1_000 }, () => change(TENANT_A, ...failing()));
    expect(await emit(records)).toEqual([]);
    const jobs = allJobs(sent);
    expect(jobs).toHaveLength(5);
    expect(jobs.map((j) => j.events.length)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(sent.map((s) => s.queue))).toEqual(new Set(['webhook']));
    expect(jobs.every((j) => j.subscriptionId === SUB_1 && j.tenantId === TENANT_A)).toBe(true);
    expect(jobs.every((j) => j.attempt === 0 && j.firstAttemptAt === NOW)).toBe(true);
    expect(new Set(allEvents(sent).map((e) => e.id)).size).toBe(1_000);
  });

  it('REQ-ENG-009 AC1 one job per subscription and tenant, never one per document', async () => {
    const { sent, emit } = setup({
      [TENANT_A]: [sub(SUB_1), sub(SUB_2, { events: ['failed'] })],
      [TENANT_B]: [sub(SUB_1)],
    });
    const records = [
      ...Array.from({ length: 30 }, () => change(TENANT_A, ...failing())),
      ...Array.from({ length: 20 }, () => change(TENANT_B, ...failing())),
    ];
    await emit(records);
    const jobs = allJobs(sent);
    expect(jobs.map((j) => [j.tenantId, j.subscriptionId, j.events.length]).sort()).toEqual(
      [
        [TENANT_A, SUB_1, 30],
        [TENANT_A, SUB_2, 30],
        [TENANT_B, SUB_1, 20],
      ].sort(),
    );
  });

  it('REQ-ENG-009 AC1 a job is split at 200 KB as well as at 200 events', () => {
    const ref = 'R'.repeat(256);
    const event: WebhookEvent = {
      id: webhookEventId(randomUUID(), 'sent', 1),
      type: 'sent',
      at: NOW,
      artifactId: randomUUID(),
      kind: 'file',
      direction: 'out',
      fromPartner: ref,
      toPartner: ref,
      messageType: ref,
      businessRef: ref,
      controlRef: ref,
      stage: 'sent',
      status: 'ok',
      ackState: 'expected',
      test: false,
    };
    const batches = batchEvents(
      Array.from({ length: 200 }, () => event),
      300,
    );
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toHaveLength(200);
    for (const events of batches) {
      const job = {
        type: 'webhook',
        tenantId: TENANT_A,
        subscriptionId: SUB_1,
        attempt: 0,
        firstAttemptAt: NOW,
        events,
      };
      expect(jobMessageSchema.safeParse(job).success).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(job))).toBeLessThanOrEqual(WEBHOOK_JOB_LIMITS.bytes);
    }
  });
});

describe('WP-812 AC2 derivation from old and new images (CR-092 section 4)', () => {
  const inFile = { kind: 'file', direction: 'in' } as const;
  const outFile = { kind: 'file', direction: 'out' } as const;
  const doc = { kind: 'document', direction: 'out' } as const;
  const cases: [string, Partial<Artifact>, Partial<Artifact> | undefined, string[]][] = [
    [
      'inbound file created',
      { ...inFile, stage: 'received', status: 'queued' },
      undefined,
      ['received'],
    ],
    [
      'inbound file leased',
      { ...inFile, stage: 'received', status: 'processing' },
      { ...inFile, stage: 'received', status: 'queued' },
      [],
    ],
    ['outbound file created', { ...outFile, stage: 'enveloped', status: 'queued' }, undefined, []],
    [
      'inbound document created',
      { kind: 'document', direction: 'in', stage: 'parsed', status: 'queued' },
      undefined,
      [],
    ],
    [
      'document created at translated',
      { ...doc, stage: 'translated', status: 'queued' },
      undefined,
      ['translated'],
    ],
    [
      'document reaches translated',
      { ...doc, stage: 'translated', status: 'queued' },
      { ...doc, stage: 'parsed', status: 'ok' },
      ['translated'],
    ],
    [
      'translated document leased',
      { ...doc, stage: 'translated', status: 'processing' },
      { ...doc, stage: 'translated', status: 'queued' },
      [],
    ],
    [
      'outbound file reaches sent',
      { ...outFile, stage: 'sent', status: 'ok', ackState: 'expected' },
      { ...outFile, stage: 'enveloped', status: 'processing' },
      ['sent'],
    ],
    [
      'sent file updated',
      { ...outFile, stage: 'sent', status: 'ok', ackState: 'overdue' },
      { ...outFile, stage: 'sent', status: 'ok', ackState: 'expected' },
      [],
    ],
    [
      'ack accepted',
      { ...outFile, stage: 'sent', ackState: 'accepted' },
      { ...outFile, stage: 'sent', ackState: 'expected' },
      ['acknowledged'],
    ],
    [
      'ack partial',
      { ...outFile, stage: 'sent', ackState: 'partial' },
      { ...outFile, stage: 'sent', ackState: 'overdue' },
      ['acknowledged'],
    ],
    [
      'ack rejected',
      { ...outFile, stage: 'sent', ackState: 'rejected' },
      { ...outFile, stage: 'sent', ackState: 'expected' },
      ['acknowledged'],
    ],
    [
      'ack unchanged',
      { ...outFile, stage: 'sent', ackState: 'accepted', status: 'ok' },
      { ...outFile, stage: 'sent', ackState: 'accepted', status: 'processing' },
      [],
    ],
    [
      'status becomes error',
      { ...outFile, stage: 'enveloped', status: 'error' },
      { ...outFile, stage: 'enveloped', status: 'processing' },
      ['failed'],
    ],
    [
      'error stays error',
      { ...outFile, stage: 'enveloped', status: 'error', attempt: 2 },
      { ...outFile, stage: 'enveloped', status: 'error' },
      [],
    ],
    [
      'retried out of error',
      { ...outFile, stage: 'enveloped', status: 'queued' },
      { ...outFile, stage: 'enveloped', status: 'error' },
      [],
    ],
  ];

  it.each(cases)('REQ-API-016 AC2 %s', (_name, after, before, expected) => {
    const events = webhookEventsOf(change(TENANT_A, after, before));
    expect(events.map((e) => e.type)).toEqual(expected);
  });

  it('REQ-API-016 AC2 removals, links and unreadable images give no events', () => {
    const removed = change(TENANT_A, { ...inFile, stage: 'received' });
    expect(webhookEventsOf({ ...removed, eventName: 'REMOVE' })).toEqual([]);
    const link = { eventName: 'INSERT', keys: keys.childLink(TENANT_A, P, Q), newImage: {} };
    expect(webhookEventsOf(link as TrackingChangeRecord)).toEqual([]);
    const broken = change(TENANT_A, inFile);
    expect(webhookEventsOf({ ...broken, newImage: { ...broken.newImage, version: 'x' } })).toEqual(
      [],
    );
  });
});

describe('WP-812 AC3 stable event ids', () => {
  it('REQ-API-016 AC3 a redelivered stream batch produces events with the same ids', async () => {
    const records = [
      change(TENANT_A, ...failing({ version: 4 })),
      change(TENANT_A, { kind: 'file', direction: 'in', stage: 'received', status: 'queued' }),
    ];
    const first = setup({ [TENANT_A]: [sub(SUB_1)] });
    await first.emit(records);
    const again = setup({ [TENANT_A]: [sub(SUB_1)] });
    await again.emit(records);
    const ids = allEvents(first.sent).map((e) => e.id);
    expect(ids).toHaveLength(2);
    expect(allEvents(again.sent).map((e) => e.id)).toEqual(ids);
    const failed = allEvents(first.sent).find((e) => e.type === 'failed');
    expect(failed?.id).toBe(webhookEventId(failed?.artifactId ?? '', 'failed', 4));
  });

  it('REQ-API-016 AC3 a later change of the same artifact gets a new id', async () => {
    const id = randomUUID();
    const { sent, emit } = setup({ [TENANT_A]: [sub(SUB_1)] });
    await emit([change(TENANT_A, ...failing({ id, version: 2 }))]);
    await emit([change(TENANT_A, ...failing({ id, version: 6 }))]);
    expect(new Set(allEvents(sent).map((e) => e.id)).size).toBe(2);
  });
});

describe('WP-812 AC4 filters', () => {
  const matched = async (subscription: CompiledWebhook, after: Partial<Artifact>) => {
    const { sent, emit } = setup({ [TENANT_A]: [subscription] });
    await emit([change(TENANT_A, ...failing(after))]);
    return allEvents(sent).length;
  };

  it('REQ-API-016 AC4 the partner filter excludes other partners', async () => {
    const only = sub(SUB_1, { partnerIds: [P] });
    expect(await matched(only, { fromPartnerId: P })).toBe(1);
    expect(await matched(only, { fromPartnerId: undefined, toPartnerId: P })).toBe(1);
    expect(await matched(only, { fromPartnerId: Q })).toBe(0);
    expect(await matched(only, { fromPartnerId: undefined })).toBe(0);
  });

  it('REQ-API-016 AC4 the message type filter excludes other message types', async () => {
    const only = sub(SUB_1, { messageTypes: ['810'] });
    expect(await matched(only, { messageType: '810' })).toBe(1);
    expect(await matched(only, { messageType: '850' })).toBe(0);
    expect(await matched(only, { messageType: undefined })).toBe(0);
  });

  it('REQ-API-016 AC4 test documents are excluded unless the subscription includes them', async () => {
    expect(await matched(sub(SUB_1), { test: true })).toBe(0);
    expect(await matched(sub(SUB_1), { test: false })).toBe(1);
    expect(await matched(sub(SUB_1, { includeTest: true }), { test: true })).toBe(1);
  });

  it('REQ-API-016 AC4 the event filter excludes other event types', async () => {
    expect(await matched(sub(SUB_1, { events: ['sent'] }), {})).toBe(0);
    expect(await matched(sub(SUB_1, { events: ['failed'] }), {})).toBe(1);
  });

  it('REQ-API-016 a tenant without subscriptions or snapshot sends nothing', async () => {
    const { sent, emit } = setup({ [TENANT_A]: [] });
    expect(await emit([change(TENANT_A, ...failing()), change(TENANT_B, ...failing())])).toEqual(
      [],
    );
    expect(sent).toEqual([]);
  });
});

describe('WP-812 AC5 metadata only (REQ-API-016)', () => {
  it('REQ-API-016 AC5 an event carries ids and metadata, never payload, tree, blob or bytes', async () => {
    const { sent, emit } = setup({ [TENANT_A]: [sub(SUB_1)] });
    await emit([
      change(
        TENANT_A,
        ...failing({
          kind: 'file',
          direction: 'out',
          stage: 'enveloped',
          toPartnerId: Q,
          businessRef: 'PO-1',
          controlRef: '000000001',
          filename: `${PAYLOAD}.edi`,
          blob: { key: `t/${TENANT_A}/out/secret-blob-key`, offset: 0, length: 10 },
          tree: { key: `t/${TENANT_A}/chunks/secret-tree-key`, offset: 0, length: 10 },
          error: { code: 'CHANNEL_UNREACHABLE', message: PAYLOAD, details: { body: PAYLOAD } },
        } as Partial<Artifact>),
      ),
    ]);
    const [event] = allEvents(sent);
    expect(event).toEqual({
      id: expect.any(String),
      type: 'failed',
      at: NOW,
      artifactId: expect.any(String),
      kind: 'file',
      direction: 'out',
      fromPartner: 'ACME',
      toPartner: 'GLOBEX',
      messageType: '850',
      businessRef: 'PO-1',
      controlRef: '000000001',
      stage: 'enveloped',
      status: 'error',
      ackState: 'none',
      errorCode: 'CHANNEL_UNREACHABLE',
      test: false,
    });
    const text = JSON.stringify(sent);
    for (const secret of [PAYLOAD, 'secret-blob-key', 'secret-tree-key']) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('WP-812 AC6 a failing send never stops indexing', () => {
  function streams(sendFails: (job: Job) => boolean) {
    const search = new MemorySearchIndex();
    const hooks = setup({ [TENANT_A]: [sub(SUB_1), sub(SUB_2)] }, sendFails);
    const handler = createStreamsHandler({
      search,
      clock: new TestClock(NOW),
      logger: hooks.deps.logger,
      metrics: { emit: () => {} },
      webhooks: createWebhookEmitter(hooks.deps),
    });
    return { search, handler, ...hooks };
  }
  const items = () =>
    Array.from({ length: 3 }, (_, n) =>
      artifactItem(TENANT_A, {
        status: 'error',
        updatedAt: '2026-11-20T00:00:03.000Z',
        version: n + 1,
      }),
    );

  it('REQ-API-016 AC6 the batch is indexed, the failure logged and counted, and only its records retried', async () => {
    const failingSub = (job: Job) => 'type' in job && job.subscriptionId === SUB_1;
    const { search, handler, sent, lines, metrics } = streams(failingSub);
    const Records = items().map((item, n) => streamRecord(String(n + 1), item, 'INSERT'));
    const result = await handler({ Records });
    expect((await search.query(TENANT_A, WINDOW, {})).totalCount).toBe(3);
    expect(result.batchItemFailures.map((f) => f.itemIdentifier).sort()).toEqual(['1', '2', '3']);
    // The other subscription's job still went out.
    expect(allJobs(sent).map((j) => j.subscriptionId)).toEqual([SUB_2]);
    expect(metrics).toEqual([['WebhookEnqueueFailed', 1]]);
    expect(lines).toMatchObject([
      {
        level: 'warn',
        message: 'webhook.enqueue_failed',
        tenantId: TENANT_A,
        subscriptionId: SUB_1,
        code: 'CHANNEL_UNREACHABLE',
      },
    ]);
  });

  it('REQ-API-016 AC6 the stream retry repeats the send with the same event ids', async () => {
    let down = true;
    const { search, handler, sent } = streams(() => down);
    const Records = items().map((item, n) => streamRecord(String(n + 1), item, 'INSERT'));
    expect((await handler({ Records })).batchItemFailures).toHaveLength(3);
    expect(sent).toEqual([]);
    const indexed = await search.query(TENANT_A, WINDOW, {});
    down = false;
    expect(await handler({ Records })).toEqual({ batchItemFailures: [] });
    // Indexing the same versions again changes nothing; only the send is new.
    expect(await search.query(TENANT_A, WINDOW, {})).toEqual(indexed);
    expect(
      allJobs(sent)
        .map((j) => [j.subscriptionId, j.events.length])
        .sort(),
    ).toEqual([
      [SUB_1, 3],
      [SUB_2, 3],
    ]);
  });

  it('REQ-API-016 AC6 a snapshot that cannot be read retries the records, not the index', async () => {
    const { search, handler, deps, lines, metrics } = streams(() => false);
    deps.config.current = async () => {
      throw new SpurError('INTERNAL', 'blob store down');
    };
    const Records = items().map((item, n) => streamRecord(String(n + 1), item, 'INSERT'));
    expect((await handler({ Records })).batchItemFailures).toHaveLength(3);
    expect((await search.query(TENANT_A, WINDOW, {})).totalCount).toBe(3);
    expect(metrics).toEqual([['WebhookEnqueueFailed', 1]]);
    expect(lines).toMatchObject([
      { level: 'error', message: 'webhook.config_failed', tenantId: TENANT_A, code: 'INTERNAL' },
    ]);
  });
});

describe('WP-812 review: one bad event never fails its subscription (REQ-API-016)', () => {
  const LIMIT = WEBHOOK_EVENT_LIMITS.textLength;

  it('REQ-API-016 the reviewer probe: 10 documents and one 300-character business ref all go out', async () => {
    const { sent, emit, metrics } = setup({ [TENANT_A]: [sub(SUB_1)] });
    const records = [
      ...Array.from({ length: 10 }, () => change(TENANT_A, ...failing())),
      change(TENANT_A, ...failing({ businessRef: 'B'.repeat(300) })),
    ];
    expect(await emit(records)).toEqual([]);
    expect(allEvents(sent)).toHaveLength(11);
    expect(metrics).toEqual([]);
  });

  it('REQ-API-016 an event out of bounds is dropped, logged and counted; the others go out', async () => {
    const { sent, emit, lines, metrics } = setup({ [TENANT_A]: [sub(SUB_1)] });
    const bad = change(TENANT_A, ...failing({ controlRef: 'C'.repeat(LIMIT + 1) }));
    const records = [...Array.from({ length: 10 }, () => change(TENANT_A, ...failing())), bad];
    expect(await emit(records)).toEqual([]);
    expect(allEvents(sent)).toHaveLength(10);
    expect(metrics).toEqual([['WebhookEventsDropped', 1]]);
    expect(lines).toEqual([
      {
        level: 'warn',
        message: 'webhook.event_dropped',
        tenantId: TENANT_A,
        artifactId: bad.newImage?.id,
        eventId: expect.any(String),
        type: 'failed',
        code: 'FIELD_INVALID',
        paths: ['controlRef'],
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain('CCCC');
  });

  const fields: [string, (value: string) => Partial<Artifact>, [string, string] | undefined][] = [
    ['businessRef', (v) => ({ businessRef: v }), undefined],
    ['controlRef', (v) => ({ controlRef: v }), undefined],
    ['messageType', (v) => ({ messageType: v }), undefined],
    ['fromPartner', () => ({ fromPartnerId: P }), undefined],
    ['toPartner', () => ({ fromPartnerId: undefined, toPartnerId: Q }), undefined],
  ];

  it.each(fields)(
    'REQ-API-016 %s at the limit is delivered, one above it is dropped',
    async (field, over) => {
      for (const [length, delivered] of [
        [LIMIT, 1],
        [LIMIT + 1, 0],
      ] as const) {
        const value = 'X'.repeat(length);
        const codes: [string, string] = [
          field === 'fromPartner' ? value : 'ACME',
          field === 'toPartner' ? value : 'GLOBEX',
        ];
        const { sent, emit } = setup({ [TENANT_A]: [sub(SUB_1)] }, undefined, codes);
        expect(await emit([change(TENANT_A, ...failing(over(value)))])).toEqual([]);
        const events = allEvents(sent);
        expect(events).toHaveLength(delivered);
        if (delivered === 1) expect(events[0]).toMatchObject({ [field]: value });
      }
    },
  );

  it('REQ-API-016 an empty reference is left out rather than failing the event', async () => {
    const { sent, emit } = setup({ [TENANT_A]: [sub(SUB_1)] });
    // The artifact codec allows an empty business ref (the other text fields need one character).
    await emit([change(TENANT_A, ...failing({ businessRef: '' }))]);
    const [event] = allEvents(sent);
    expect(event).toBeDefined();
    expect(event).not.toHaveProperty('businessRef');
  });
});

describe('WP-812 review: tenant isolation', () => {
  it('REQ-SEC-003 a record keyed under tenant A whose image says tenant B is skipped', async () => {
    const { sent, emit, lines, metrics } = setup({
      [TENANT_A]: [sub(SUB_1)],
      [TENANT_B]: [sub(SUB_1)],
    });
    const forged = change(TENANT_B, ...failing());
    const id = String(forged.newImage?.id);
    const record = { ...forged, keys: keys.artifact(TENANT_A, id) };
    const otherId = {
      ...change(TENANT_A, ...failing()),
      keys: keys.artifact(TENANT_A, randomUUID()),
    };
    expect(await emit([record, otherId])).toEqual([]);
    expect(sent).toEqual([]);
    expect(metrics).toEqual([['WebhookEventsDropped', 2]]);
    expect(lines).toMatchObject([
      { level: 'warn', message: 'webhook.record_mismatch', tenantId: TENANT_A, artifactId: id },
      { level: 'warn', message: 'webhook.record_mismatch', tenantId: TENANT_A },
    ]);
    expect(webhookEventsOf(record)).toEqual([]);
  });

  it('REQ-SEC-003 a snapshot of another tenant is never used', async () => {
    const { sent, emit, deps } = setup({ [TENANT_A]: [sub(SUB_1)] });
    deps.config.current = async () => configOf(TENANT_B, [sub(SUB_1)]);
    expect(await emit([change(TENANT_A, ...failing())])).toEqual([]);
    expect(sent).toEqual([]);
  });
});
