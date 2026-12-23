import { describe, expect, it } from 'vitest';
import { createInProcessIndexer } from '../../src/index.ts';
import { artifactId, change, harness } from './support.ts';

describe('WP-312 AC6 in-process entry', () => {
  it('REQ-SRCH-001 indexes off the write path and batches what is queued', async () => {
    const { search, deps } = harness();
    const onChange = createInProcessIndexer(deps);
    void onChange([change({ id: artifactId(1) })]);
    void onChange([change({ id: artifactId(2) })]);
    expect(search.calls).toHaveLength(0);
    await onChange.idle();
    expect(search.calls.map((docs) => docs.length)).toEqual([2]);
    void onChange([change({ id: artifactId(3) })]);
    await onChange.idle();
    expect(search.docs.size).toBe(3);
  });

  it('REQ-SRCH-001 splits the queue at the batch size', async () => {
    const { search, deps } = harness();
    const onChange = createInProcessIndexer(deps, { batchSize: 2 });
    void onChange([1, 2, 3].map((n) => change({ id: artifactId(n) })));
    await onChange.idle();
    expect(search.calls.map((docs) => docs.length)).toEqual([2, 1]);
  });

  it('REQ-SRCH-001 back-pressure: a full queue holds the writer until it drains', async () => {
    const { search, deps } = harness();
    const onChange = createInProcessIndexer(deps, { batchSize: 1, maxQueued: 1 });
    await onChange([change({ id: artifactId(1) })]);
    expect(search.calls).toHaveLength(0);
    await onChange([change({ id: artifactId(2) }), change({ id: artifactId(3) })]);
    expect(search.docs.size).toBeGreaterThanOrEqual(2);
    await onChange.idle();
    expect(search.docs.size).toBe(3);
  });

  it('REQ-SRCH-001 retries failed records, then logs and drops them without throwing', async () => {
    const { search, logs, deps } = harness();
    const onChange = createInProcessIndexer(deps, { attempts: 2, retryDelayMs: 1 });
    search.errors.push(new Error('down'));
    await onChange([change({ id: artifactId(1) })]);
    await onChange.idle();
    expect(search.docs.size).toBe(1);
    expect(logs.filter((l) => l.level === 'error')).toEqual([]);

    search.errors.push(new Error('down'), new Error('down'));
    await onChange([change({ id: artifactId(2) })]);
    await onChange.idle();
    expect(search.docs.size).toBe(1);
    expect(logs.filter((l) => l.level === 'error')).toMatchObject([
      { message: 'index records dropped', data: { dropped: 1, attempts: 2 } },
    ]);
    await onChange([change({ id: artifactId(3) })]);
    await onChange.idle();
    expect(search.docs.has(artifactId(3))).toBe(true);
  });

  it('REQ-SRCH-001 an unexpected error is logged and the queue keeps going', async () => {
    const { search, logs, deps } = harness();
    let broken = true;
    const metrics = {
      emit: () => {
        if (broken) throw new Error('sink closed');
      },
    };
    const onChange = createInProcessIndexer({ ...deps, metrics });
    await onChange([change({ id: artifactId(1) })]);
    await onChange.idle();
    expect(logs).toMatchObject([{ level: 'error', data: { errorName: 'Error' } }]);
    broken = false;
    await onChange([change({ id: artifactId(2) })]);
    await onChange.idle();
    expect(search.docs.size).toBe(2);
  });
});
