import type { Artifact } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import {
  attributeSize,
  buildArtifact,
  DEFAULT_RETENTION,
  decodeArtifact,
  decodeChildLink,
  decodeConfigPointer,
  decodeControlNumber,
  decodeCounter,
  decodeCounterAllocation,
  decodeCounterRange,
  decodeEvent,
  decodeInboundSeen,
  decodeMergeBatch,
  decodeMergeMember,
  decodeRun,
  decodeRunCounts,
  decodeStateEntry,
  encodeArtifact,
  encodeChildLink,
  encodeConfigPointer,
  encodeControlNumber,
  encodeCounter,
  encodeCounterAllocation,
  encodeEvent,
  encodeInboundSeen,
  encodeMergeBatch,
  encodeMergeMember,
  encodeRun,
  encodeStateEntry,
  INLINE_LIMIT_BYTES,
  ITEM_LIMIT_BYTES,
  isMergeFileListed,
  isQueuedListed,
  itemSize,
  jsonAttribute,
  parseInput,
  stageResultSchema,
  ttlAfterDays,
} from '../src/codecs/index.ts';
import { indexKeys } from '../src/keys.ts';

const T = '0190a000-0000-7000-8000-000000000001';
const A = '0190a000-0000-7000-8000-0000000000a1';
const R = '0190a000-0000-7000-8000-0000000000f1';
const NOW = '2026-12-21T12:00:00.000Z';

function artifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    ...buildArtifact(
      T,
      { id: A, kind: 'document', direction: 'out', stage: 'translated', runId: R },
      NOW,
    ),
    ...overrides,
  };
}

describe('REQ-TRK-004 item size caps', () => {
  it('REQ-TRK-004 the codec rejects an inline tree over 4 KB', () => {
    const tree = { key: 'x'.repeat(INLINE_LIMIT_BYTES), offset: 0, length: 1 };
    expect(() => encodeArtifact(artifact({ tree }), DEFAULT_RETENTION)).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        message: expect.stringMatching(/tree .* S3 pointer/),
      }),
    );
    expect(() =>
      encodeArtifact(
        artifact({ tree: { key: 't/1/proc/a.cdx', offset: 0, length: 9 } }),
        DEFAULT_RETENTION,
      ),
    ).not.toThrow();
  });

  it('REQ-TRK-004 the codec rejects an inline error detail over 4 KB', () => {
    const error = {
      code: 'MAPPING_ERROR' as const,
      message: 'm',
      details: { stack: 'x'.repeat(5000) },
    };
    expect(() => encodeArtifact(artifact({ status: 'error', error }), DEFAULT_RETENTION)).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        message: expect.stringMatching(/error.details/),
      }),
    );
    const small = { ...error, details: { stack: 'x'.repeat(4000) } };
    expect(
      decodeArtifact(encodeArtifact(artifact({ status: 'error', error: small }), DEFAULT_RETENTION))
        .error,
    ).toEqual(small);
  });

  it('REQ-TRK-004 the codec rejects any item over 100 KB', () => {
    const event = {
      artifactId: A,
      at: NOW,
      seq: 0,
      level: 'info' as const,
      message: 'x'.repeat(ITEM_LIMIT_BYTES),
    };
    expect(() => encodeEvent(T, event, DEFAULT_RETENTION)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID', message: expect.stringMatching(/100 KB/) }),
    );
    expect(() =>
      encodeEvent(T, { ...event, message: 'x'.repeat(90_000) }, DEFAULT_RETENTION),
    ).not.toThrow();
  });

  it('REQ-TRK-004 sizes follow DynamoDB item-size rules', () => {
    expect(attributeSize('abc')).toBe(3);
    expect(attributeSize('é')).toBe(2);
    expect(attributeSize(true)).toBe(1);
    expect(attributeSize(null)).toBe(1);
    expect(attributeSize(12345)).toBe(4);
    expect(attributeSize(0)).toBe(2);
    expect(attributeSize(10n ** 30n)).toBe(17);
    expect(attributeSize(['a', 1])).toBe(3 + 2 + 3);
    expect(attributeSize({ k: 'v' })).toBe(3 + 1 + 1 + 1);
    expect(itemSize({ PK: 'ab', n: 1 })).toBe(2 + 2 + 1 + 2);
  });
});

describe('REQ-TRK-001 item codecs round-trip and set ttl', () => {
  it('REQ-TRK-001 artifact', () => {
    const a = artifact({ blob: { key: 'b', offset: 1, length: 2 }, businessRef: '' });
    const item = encodeArtifact(a, DEFAULT_RETENTION);
    expect(item).toMatchObject({ PK: `T#${T}#A#${A}`, SK: 'META', type: 'artifact', tenantId: T });
    expect(item.ttl).toBe(ttlAfterDays(NOW, 400));
    expect(item.GSI1PK).toBeUndefined();
    expect(decodeArtifact(item)).toEqual(a);
    expect(() => decodeArtifact({ PK: 'x', SK: 'y', id: 'nope' })).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }),
    );
  });

  it('CR-035 REQ-TRK-001 a queued artifact carries the GSI5 keys from its updatedAt and no other status does', () => {
    const later = '2026-12-21T12:30:00.000Z';
    const queued = encodeArtifact(artifact({ updatedAt: later }), DEFAULT_RETENTION);
    expect(queued).toMatchObject(indexKeys.gsi5(A, later));
    expect(queued.GSI5PK).toMatch(/^QUEUED#(\d|1[0-5])$/);
    for (const status of ['processing', 'ok', 'error', 'discarded', 'superseded'] as const) {
      const item = encodeArtifact(
        artifact({ status, ...(status === 'processing' ? { leaseUntil: later } : {}) }),
        DEFAULT_RETENTION,
      );
      expect(item.GSI5PK).toBeUndefined();
      expect(item.GSI5SK).toBeUndefined();
    }
  });

  it('CR-035 CR-036 Q-294 a counted: false artifact carries the QUEUED# keys at enveloped and the MERGEQ# keys at translated', () => {
    const batchFile = artifact({ kind: 'file', stage: 'translated' });
    expect(encodeArtifact(batchFile, DEFAULT_RETENTION, false)).toMatchObject(
      indexKeys.gsi5Merge(A, NOW),
    );
    expect(encodeArtifact(batchFile, DEFAULT_RETENTION, true).GSI5PK).toBeDefined();
    const merged = artifact({ kind: 'file', stage: 'enveloped' });
    expect(encodeArtifact(merged, DEFAULT_RETENTION, false)).toMatchObject(indexKeys.gsi5(A, NOW));
    for (const stage of ['received', 'parsed', 'enveloped', 'sent'] as const) {
      expect(isQueuedListed({ status: 'queued', stage }, false)).toBe(true);
    }
    expect(isQueuedListed({ status: 'queued', stage: 'translated' }, false)).toBe(false);
    expect(isQueuedListed({ status: 'processing', stage: 'enveloped' }, true)).toBe(false);
  });

  it('CR-036 REQ-TRK-001 only a queued, counted: false artifact at translated carries the MERGEQ# keys', () => {
    const statuses = ['queued', 'processing', 'ok', 'error', 'discarded', 'superseded'] as const;
    const stages = ['received', 'parsed', 'translated', 'enveloped', 'sent'] as const;
    for (const status of statuses) {
      for (const stage of stages) {
        for (const counted of [true, false]) {
          const item = encodeArtifact(
            artifact({
              kind: 'file',
              status,
              stage,
              ...(status === 'processing' ? { leaseUntil: NOW } : {}),
            }),
            DEFAULT_RETENTION,
            counted,
          );
          const merge = status === 'queued' && !counted && stage === 'translated';
          expect(isMergeFileListed({ status, stage }, counted)).toBe(merge);
          if (merge) {
            expect(item).toMatchObject(indexKeys.gsi5Merge(A, NOW));
            expect(item.GSI5PK).toMatch(/^MERGEQ#(\d|1[0-5])$/);
          } else if (status === 'queued') {
            expect(item).toMatchObject(indexKeys.gsi5(A, NOW));
          } else {
            expect(item.GSI5PK).toBeUndefined();
            expect(item.GSI5SK).toBeUndefined();
          }
        }
      }
    }
  });

  it('REQ-TRK-001 every other item type', () => {
    const r = DEFAULT_RETENTION;
    const link = {
      parentId: A,
      childId: R,
      kind: 'document' as const,
      stage: 'parsed' as const,
      status: 'queued' as const,
    };
    expect(decodeChildLink(encodeChildLink(T, link, NOW, r))).toEqual(link);
    const event = {
      artifactId: A,
      at: NOW,
      seq: 2,
      level: 'warn' as const,
      message: 'm',
      code: 'X',
      data: { a: 1 },
    };
    const eventItem = encodeEvent(T, event, r);
    expect(eventItem.ttl).toBe(ttlAfterDays(NOW, 90));
    expect(decodeEvent(eventItem)).toEqual(event);
    const run = {
      tenantId: T,
      id: R,
      trigger: 'manual' as const,
      status: 'running' as const,
      startedAt: NOW,
    };
    expect(decodeRun(encodeRun(run, r))).toEqual(run);
    // CR-033: every run item carries the GSI4 run-list keys.
    expect(encodeRun(run, r)).toMatchObject({ GSI4PK: `T#${T}#RUNS`, GSI4SK: `${NOW}#${R}` });
    expect(decodeRunCounts({ PK: 'p', SK: 's', ok: 3, error: 1n })).toEqual({
      pending: 0,
      ok: 3,
      error: 1,
    });
    const batch = {
      mergeKey: 'm',
      batchId: 'b',
      status: 'open' as const,
      memberCount: 0,
      bytes: 0,
    };
    const batchItem = encodeMergeBatch(T, batch, NOW, r);
    expect(batchItem.ttl).toBe(ttlAfterDays(NOW, 30));
    expect(decodeMergeBatch(batchItem)).toEqual(batch);
    const member = { mergeKey: 'm', batchId: 'b', artifactId: A, ref: { key: 'k' }, size: 0 };
    expect(decodeMergeMember(encodeMergeMember(T, member, NOW, r))).toEqual(member);
    const counterItem = encodeCounter(T, 'c', 2n ** 60n);
    expect(counterItem.ttl).toBeUndefined();
    expect(decodeCounter(counterItem)).toEqual({ key: 'c', value: 2n ** 60n });
    expect(decodeCounter({ ...counterItem, value: 5 })).toEqual({ key: 'c', value: 5n });
    const allocation = { artifactId: A, key: 'c', callIndex: 1, value: 9n };
    expect(decodeCounterAllocation(encodeCounterAllocation(T, allocation, NOW, r))).toEqual(
      allocation,
    );
    const seen = {
      channelId: 'ch',
      sha256: 'a'.repeat(64),
      filename: 'f',
      seenAt: NOW,
      artifactId: A,
      ttlSeconds: 60,
    };
    const seenItem = encodeInboundSeen(T, seen);
    expect(seenItem.ttl).toBe(Date.parse(NOW) / 1000 + 60);
    expect(decodeInboundSeen(seenItem)).toEqual({
      channelId: 'ch',
      sha256: seen.sha256,
      filename: 'f',
      firstArtifactId: A,
      seenAt: NOW,
    });
    const cn = {
      partnerId: 'p',
      standard: 'edifact' as const,
      level: 'interchange',
      direction: 'in' as const,
      value: '1',
      artifactId: A,
    };
    expect(decodeControlNumber(encodeControlNumber(T, cn, NOW, r))).toEqual(cn);
    const state = encodeStateEntry(
      T,
      { namespace: 'n', key: 'k', value: { a: [1] }, ttlSeconds: 10 },
      3,
      NOW,
    );
    expect(decodeStateEntry(state)).toEqual({
      namespace: 'n',
      key: 'k',
      value: { a: [1] },
      version: 3,
      expiresAt: '2026-12-21T12:00:10.000Z',
    });
    expect(() =>
      encodeStateEntry(T, { namespace: 'n', key: 'k', value: undefined }, 1, NOW),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    const pointer = { version: 4, blobKey: 'k' };
    expect(decodeConfigPointer(encodeConfigPointer(T, pointer))).toEqual(pointer);
  });

  it('REQ-ENV-004 CR-043 WP-703 a TRADACOMS control number round-trips', () => {
    const cn = {
      partnerId: 'p',
      standard: 'tradacoms' as const,
      level: 'interchange',
      direction: 'in' as const,
      value: 'TX0001',
      artifactId: A,
    };
    const item = encodeControlNumber(T, cn, NOW, DEFAULT_RETENTION);
    expect(decodeControlNumber(item)).toEqual(cn);
  });

  it('CR-040 REQ-TRK-002 merge batches carry bytes and members carry size', () => {
    const r = DEFAULT_RETENTION;
    const batch = {
      mergeKey: 'm',
      batchId: 'b',
      status: 'open' as const,
      memberCount: 3,
      bytes: 60,
    };
    const batchItem = encodeMergeBatch(T, batch, NOW, r);
    expect(batchItem.bytes).toBe(60);
    expect(decodeMergeBatch(batchItem)).toEqual(batch);
    expect(decodeMergeBatch({ ...batchItem, bytes: 60n })).toEqual(batch);
    const member = { mergeKey: 'm', batchId: 'b', artifactId: A, ref: { key: 'k' }, size: 42 };
    const memberItem = encodeMergeMember(T, member, NOW, r);
    expect(memberItem.size).toBe(42);
    expect(decodeMergeMember(memberItem)).toEqual(member);
  });

  it('CR-040 an item written before bytes and size existed decodes them as 0', () => {
    const r = DEFAULT_RETENTION;
    const batch = { mergeKey: 'm', batchId: 'b', status: 'flushing' as const, memberCount: 2 };
    const { bytes: _bytes, ...oldBatch } = encodeMergeBatch(T, { ...batch, bytes: 9 }, NOW, r);
    expect(decodeMergeBatch(oldBatch)).toEqual({ ...batch, bytes: 0 });
    const member = { mergeKey: 'm', batchId: 'b', artifactId: A, ref: { key: 'k' } };
    const { size: _size, ...oldMember } = encodeMergeMember(T, { ...member, size: 9 }, NOW, r);
    expect(decodeMergeMember(oldMember)).toEqual({ ...member, size: 0 });
  });

  it('CR-040 REQ-CNT-001 a range allocation stores its first value and count and lists as one entry', () => {
    const r = DEFAULT_RETENTION;
    const allocation = { artifactId: A, key: 'c', callIndex: 0, value: 7n };
    const rangeItem = encodeCounterAllocation(T, allocation, NOW, r, 25);
    expect(rangeItem).toMatchObject({ value: 7n, count: 25 });
    expect(decodeCounterAllocation(rangeItem)).toEqual(allocation);
    expect(decodeCounterRange(rangeItem)).toEqual({ first: 7n, count: 25 });
    // A single allocation has no count and takes one value.
    const single = encodeCounterAllocation(T, allocation, NOW, r);
    expect(single.count).toBeUndefined();
    expect(decodeCounterRange(single)).toEqual({ first: 7n, count: 1 });
  });

  it('REQ-CON-003 inputs are validated at the boundary with readable messages', () => {
    expect(() =>
      parseInput(stageResultSchema, { status: 'done', expectVersion: 1 }, 'stage result'),
    ).toThrow(/Invalid stage result: status: /);
    expect(() => jsonAttribute({ n: 1n }, 'details')).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});
