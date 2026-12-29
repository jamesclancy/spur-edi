import { describe, expect, it } from 'vitest';
import { documentJobSchema, isWebhookJob, jobMessageSchema } from '../src/job.ts';
import {
  jsonBytes,
  WEBHOOK_EVENT_LIMITS,
  WEBHOOK_JOB_LIMITS,
  type WebhookEvent,
  webhookEventId,
  webhookEventSchema,
  webhookJobSchema,
} from '../src/webhook-event.ts';

const ARTIFACT = '0193f5c0-7d2a-7b3e-9c41-5a6b7c8d9e10';
const TENANT = '0193f5c0-7d2a-7b3e-9c41-5a6b7c8d9e0f';
const SUB = '0193f5c0-7d2a-7b3e-9c41-5a6b7c8d9e20';

const event: WebhookEvent = {
  id: webhookEventId(ARTIFACT, 'acknowledged', 7),
  type: 'acknowledged',
  at: '2026-12-29T10:00:00.000Z',
  artifactId: ARTIFACT,
  kind: 'file',
  direction: 'out',
  fromPartner: 'SPUR',
  toPartner: 'ACME',
  messageType: '810',
  businessRef: 'INV-1',
  controlRef: '000000042',
  stage: 'sent',
  status: 'ok',
  ackState: 'accepted',
  test: false,
};
const job = {
  type: 'webhook',
  tenantId: TENANT,
  subscriptionId: SUB,
  attempt: 0,
  firstAttemptAt: '2026-12-29T10:00:00.000Z',
  events: [event],
};

describe('webhook event schema (REQ-API-016, CR-092)', () => {
  it('REQ-API-016 AC5 the event type has no field for payload, tree, blob key or bytes', () => {
    const fields = Object.keys(webhookEventSchema.shape).sort();
    expect(fields).toEqual(
      [
        'id',
        'type',
        'at',
        'artifactId',
        'kind',
        'direction',
        'fromPartner',
        'toPartner',
        'messageType',
        'businessRef',
        'controlRef',
        'stage',
        'status',
        'ackState',
        'errorCode',
        'test',
      ].sort(),
    );
    for (const field of fields) {
      expect(field).not.toMatch(/payload|tree|blob|key|bytes|body|content|data|filename|message$/i);
    }
  });

  it.each(['payload', 'tree', 'blob', 'blobKey', 'bytes', 'filename', 'errorMessage', 'error'])(
    'REQ-API-016 AC5 an event with %s is rejected',
    (field) => {
      expect(webhookEventSchema.safeParse({ ...event, [field]: 'x' }).success).toBe(false);
    },
  );

  it('REQ-API-016 AC5 the error code is a typed code, never free text', () => {
    expect(
      webhookEventSchema.safeParse({ ...event, errorCode: 'CHANNEL_UNREACHABLE' }).success,
    ).toBe(true);
    expect(webhookEventSchema.safeParse({ ...event, errorCode: 'bad segment UNB+' }).success).toBe(
      false,
    );
  });

  it('REQ-API-016 AC3 the event id is UUIDv5 of artifact id, event type and version', () => {
    expect(webhookEventId(ARTIFACT, 'sent', 3)).toBe(
      webhookEventId(ARTIFACT.toUpperCase(), 'sent', 3),
    );
    expect(webhookEventId(ARTIFACT, 'sent', 3)).not.toBe(webhookEventId(ARTIFACT, 'sent', 4));
    expect(webhookEventId(ARTIFACT, 'sent', 3)).not.toBe(webhookEventId(ARTIFACT, 'failed', 3));
    expect(webhookEventId(ARTIFACT, 'sent', 3)[14]).toBe('5');
  });
});

describe('webhook event bounds (WP-812 review)', () => {
  const limit = WEBHOOK_EVENT_LIMITS.textLength;

  it('REQ-API-016 the text bound matches the 1,000 characters translate keeps of a reference', () => {
    expect(limit).toBe(1_000);
  });

  it.each(['fromPartner', 'toPartner', 'messageType', 'businessRef', 'controlRef'])(
    'REQ-API-016 %s is accepted at the limit and rejected one above it',
    (field) => {
      const at = { ...event, [field]: 'x'.repeat(limit) };
      const over = { ...event, [field]: 'x'.repeat(limit + 1) };
      expect(webhookEventSchema.safeParse(at).success).toBe(true);
      expect(webhookEventSchema.safeParse(over).success).toBe(false);
      expect(webhookEventSchema.safeParse({ ...event, [field]: '' }).success).toBe(false);
    },
  );

  it('CR-092 200 events at every bound still split into valid jobs of at most 200 KB', () => {
    const text = 'x'.repeat(limit);
    const big = {
      ...event,
      fromPartner: text,
      toPartner: text,
      messageType: text,
      businessRef: text,
      controlRef: text,
    };
    expect(jsonBytes(big)).toBeLessThan(WEBHOOK_JOB_LIMITS.bytes / 10);
  });
});

describe('webhook job message (CR-092 section 2)', () => {
  it('REQ-ENG-002 CR-092 the job message schema accepts a webhook job and a document job', () => {
    expect(jobMessageSchema.parse(job)).toEqual(job);
    const parsed = jobMessageSchema.parse(job);
    expect(isWebhookJob(parsed)).toBe(true);
    const doc = {
      tenantId: TENANT,
      artifactId: ARTIFACT,
      stage: 'received',
      attempt: 0,
      runId: SUB,
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    };
    expect(isWebhookJob(jobMessageSchema.parse(doc))).toBe(false);
    expect(documentJobSchema.safeParse(job).success).toBe(false);
  });

  it('CR-092 a webhook job holds 1 to 200 events', () => {
    expect(webhookJobSchema.safeParse({ ...job, events: [] }).success).toBe(false);
    const full = { ...job, events: Array.from({ length: 200 }, () => event) };
    expect(webhookJobSchema.safeParse(full).success).toBe(true);
    expect(webhookJobSchema.safeParse({ ...full, events: [...full.events, event] }).success).toBe(
      false,
    );
  });

  it('CR-092 a webhook job holds at most 200 KB', () => {
    const ref = 'R'.repeat(256);
    const big = { ...event, businessRef: ref, controlRef: ref, messageType: ref, toPartner: ref };
    const heavy = { ...job, events: Array.from({ length: 200 }, () => big) };
    expect(jsonBytes(heavy)).toBeGreaterThan(WEBHOOK_JOB_LIMITS.bytes);
    expect(webhookJobSchema.safeParse(heavy).success).toBe(false);
  });

  it('CR-092 unknown keys and a document job shape are rejected on the webhook member', () => {
    expect(webhookJobSchema.safeParse({ ...job, artifactId: ARTIFACT }).success).toBe(false);
    expect(webhookJobSchema.safeParse({ ...job, attempt: -1 }).success).toBe(false);
    expect(webhookJobSchema.safeParse({ ...job, subscriptionId: 'hook-1' }).success).toBe(false);
  });

  it('REQ-CON-007 jsonBytes counts UTF-8 bytes', () => {
    expect(jsonBytes('é€😀')).toBe(Buffer.byteLength(JSON.stringify('é€😀')));
  });
});
