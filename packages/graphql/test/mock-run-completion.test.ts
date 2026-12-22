import { describe, expect, it } from 'vitest';
import { createMockWorld, FIXTURE_IDS, FIXTURE_NOW } from '../src/mocks/fixtures.ts';
import { MOCK_RUN_READS } from '../src/schema/runs.ts';
import { createStubContext } from '../src/stub-context.ts';
import { run } from './helpers.ts';

const RUN_ROUTE = `mutation ($routeId: ID!) {
  runRoute(routeId: $routeId) { run { id status endedAt counts { pending ok error } } errors { code } }
}`;
const READ_RUN = `query ($id: ID!) { run(id: $id) { id status endedAt counts { pending ok error } } }`;

describe('mock runRoute completion (WP-514)', () => {
  it('REQ-API-009 a mock run started by runRoute reaches a terminal status with counts', async () => {
    const world = createMockWorld();
    const ctx = () => createStubContext(world);
    const started = await run(RUN_ROUTE, { routeId: FIXTURE_IDS.route[0] }, ctx());
    expect(started.errors).toBeUndefined();
    const first = started.data?.runRoute.run;
    expect(first).toMatchObject({ status: 'RUNNING', endedAt: null });
    const id: string = first.id;
    const statuses: string[] = [];
    let last: { status: string; endedAt: string | null; counts: Record<string, number> } | null =
      null;
    for (let i = 0; i < MOCK_RUN_READS; i++) {
      const read = await run(READ_RUN, { id }, ctx());
      expect(read.errors).toBeUndefined();
      last = read.data?.run;
      statuses.push(last?.status ?? 'missing');
    }
    // Deterministic: RUNNING until the last of a fixed number of reads, then OK.
    expect(statuses).toEqual([...Array(MOCK_RUN_READS - 1).fill('RUNNING'), 'OK']);
    expect(last).toMatchObject({
      status: 'OK',
      endedAt: FIXTURE_NOW,
      counts: { pending: 0, ok: first.counts.pending, error: 0 },
    });
    expect(first.counts.pending).toBeGreaterThan(0);
    // It stays terminal on later reads.
    const again = await run(READ_RUN, { id }, ctx());
    expect(again.data?.run).toEqual(last && { id, ...last });
  });

  it('REQ-API-009 other mock runs keep their status when read', async () => {
    const world = createMockWorld();
    for (let i = 0; i < MOCK_RUN_READS + 1; i++) {
      const read = await run(READ_RUN, { id: FIXTURE_IDS.run[2] }, createStubContext(world));
      expect(read.data?.run.status).toBe('RUNNING');
    }
  });
});
