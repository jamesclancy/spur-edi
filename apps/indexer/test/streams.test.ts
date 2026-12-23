import { randomUUID } from 'node:crypto';
import { MemorySearchIndex, silentLogger, TestClock } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import type { ArtifactIndexDoc } from '@spur/ports';
import type { Item } from '@spur/tracking';
import { describe, expect, it } from 'vitest';
import { createStreamsHandler } from '../src/streams.ts';
import { artifactItem, linkItem, streamRecord, TENANT_A, TENANT_B, WINDOW } from './support.ts';

const NOW = '2026-11-20T00:00:05.000Z';

class CountingIndex extends MemorySearchIndex {
  readonly calls: number[] = [];
  rejectIds: string[] = [];
  override async upsert(docs: ArtifactIndexDoc[]): Promise<void> {
    this.calls.push(docs.length);
    await super.upsert(docs.filter((d) => !this.rejectIds.includes(d.id)));
    if (this.rejectIds.length > 0) {
      throw new SpurError('INTERNAL', 'rejected', { details: { failedIds: this.rejectIds } });
    }
  }
}

function setup() {
  const search = new CountingIndex();
  const metrics: [string, number][] = [];
  const handler = createStreamsHandler({
    search,
    clock: new TestClock(NOW),
    logger: silentLogger,
    metrics: { emit: (name, value) => metrics.push([name, value]) },
  });
  return { search, metrics, handler };
}

describe('WP-312 AC5 Streams entry point', () => {
  it('REQ-SRCH-001 an event of 100 records gives one bulk call', async () => {
    const { search, metrics, handler } = setup();
    const Records = Array.from({ length: 100 }, (_, n) =>
      streamRecord(String(n), artifactItem(TENANT_A, { updatedAt: '2026-11-20T00:00:03.000Z' })),
    );
    expect(await handler({ Records })).toEqual({ batchItemFailures: [] });
    expect(search.calls).toEqual([100]);
    expect(metrics).toEqual([['IndexLagSeconds', 2]]);
    expect((await search.query(TENANT_A, WINDOW, {})).totalCount).toBe(100);
  });

  it('REQ-SRCH-001 failing records are reported as batch item failures', async () => {
    const { search, handler } = setup();
    const rejected = artifactItem(TENANT_A);
    search.rejectIds = [rejected.id as string];
    const badAttribute = streamRecord('3', artifactItem(TENANT_A));
    (badAttribute.dynamodb as { NewImage?: object }).NewImage = { PK: { X: 'unknown type' } };
    const corrupt: Item = { ...artifactItem(TENANT_A), version: 'x' };
    const result = await handler({
      Records: [
        streamRecord('1', artifactItem(TENANT_A)),
        streamRecord('2', rejected),
        badAttribute,
        streamRecord('4', corrupt),
      ],
    });
    expect(result.batchItemFailures.map((f) => f.itemIdentifier).sort()).toEqual(['2', '3', '4']);
    expect((await search.query(TENANT_A, WINDOW, {})).totalCount).toBe(1);
  });

  it('REQ-CON-003 an event that is not a Streams event is rejected as a whole', async () => {
    const { handler } = setup();
    for (const event of [undefined, {}, { Records: [{ eventName: 'INSERT', dynamodb: {} }] }]) {
      await expect(handler(event)).rejects.toMatchObject({ code: 'FIELD_INVALID' });
    }
  });
});

describe('WP-312 AC1, AC3 and AC4 through the Streams entry point', () => {
  it('REQ-SRCH-001 late records never regress state; other items and removals are ignored', async () => {
    const { search, handler } = setup();
    const id = randomUUID();
    const at = (version: number) =>
      artifactItem(TENANT_A, { id, version, messageType: `v${version}` });
    await handler({ Records: [streamRecord('1', at(3))] });
    await handler({
      Records: [
        streamRecord('2', at(2)),
        streamRecord('3', linkItem(TENANT_A, id, randomUUID()), 'INSERT'),
        streamRecord('4', at(3), 'REMOVE'),
      ],
    });
    const page = await search.query(TENANT_A, WINDOW, {});
    expect(page.items).toMatchObject([{ id, version: 3, messageType: 'v3' }]);
    await handler({ Records: [streamRecord('5', at(4), 'REMOVE')] });
    expect(search.calls).toEqual([1, 1]);
  });

  it('REQ-SRCH-002 a query for tenant B never returns documents of tenant A', async () => {
    const { search, handler } = setup();
    const b = artifactItem(TENANT_B);
    await handler({
      Records: [streamRecord('1', artifactItem(TENANT_A)), streamRecord('2', b)],
    });
    const page = await search.query(TENANT_B, WINDOW, {});
    expect(page.items.map((d) => [d.tenantId, d.id])).toEqual([[TENANT_B, b.id]]);
  });

  it('section 4 attribute values convert to items: maps, lists, null, booleans and numbers', async () => {
    const { search, handler } = setup();
    const details = { list: [1.5, null, true], nested: { line: 3 } };
    const item = artifactItem(TENANT_A, {
      error: { code: 'MAPPING_FAILED', message: 'm', details },
    });
    await handler({ Records: [streamRecord('1', item)] });
    const [doc] = (await search.query(TENANT_A, WINDOW, {})).items;
    expect(doc?.error?.details).toEqual(details);
  });
});
