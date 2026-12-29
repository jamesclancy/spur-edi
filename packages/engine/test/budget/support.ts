// Shared by the budget tests: a tracking store over the memory table whose writes are metered
// (REQ-TRK-002), a queue that delivers every message twice (NFR-09), and a summary of what a flow
// left behind that does not depend on generated ids.
import { MemoryItemTable } from '@spur/adapters-local';
import type { Clock, JobHandler, QueueName, TrackingStore } from '@spur/ports';
import { createTrackingStore, type ItemTable, WriteMeter } from '@spur/tracking';
import { expect } from 'vitest';
import { TENANT } from '../framework/support.ts';
import { artifact } from '../parse/support.ts';
import {
  atStage,
  descendants,
  filesIn,
  runIdsOf,
  runOf,
  type ScheduledWorld,
} from '../runs/support.ts';

/** State items of the channel poll (Q-049): lease, listing, health and remembered files. */
const isPollState = (pk: unknown): boolean => String(pk).includes('#ST#sys.channel.');

/**
 * The memory table behind two write meters: one for the poll's channel state, which a poll pays once
 * however many files it finds, and one for everything else (Q-281).
 */
export function meteredTable(clock: Clock): {
  table: ItemTable;
  pipeline: WriteMeter;
  poll: WriteMeter;
} {
  const inner = new MemoryItemTable({ clock });
  const pipeline = new WriteMeter(inner);
  const poll = new WriteMeter(inner);
  const by = (pk: unknown): WriteMeter => (isPollState(pk) ? poll : pipeline);
  const table: ItemTable = {
    get: (key) => inner.get(key),
    transactGet: (keys) => inner.transactGet(keys),
    query: (request) => inner.query(request),
    queryIndex: (request) => inner.queryIndex(request),
    scanPrefix: (request) => inner.scanPrefix(request),
    put: (item, condition) => by(item.PK).put(item, condition),
    update: (key, changes, condition) => by(key.PK).update(key, changes, condition),
    delete: (key, condition) => by(key.PK).delete(key, condition),
    batchWrite: (items) => pipeline.batchWrite(items),
    transact: (ops) => pipeline.transact(ops),
  };
  return { table, pipeline, poll };
}

export interface Metered {
  tracking: (clock: Clock) => TrackingStore;
  pipeline: () => WriteMeter;
  poll: () => WriteMeter;
  /** Inbound control numbers recorded so far (REQ-ENV-004). */
  controlNumbers: () => number;
  reset(): void;
}

/**
 * A tracking store factory for `scheduledWorld` whose writes are metered. `extraWrites` makes the
 * flow pay that many more units: the parse stage writes one more item with the first control number it
 * records, so a test can show that the budget check catches a flow one unit over budget.
 */
export function metered(options: { extraWrites?: number } = {}): Metered {
  let extra = options.extraWrites ?? 0;
  let meters: ReturnType<typeof meteredTable> | undefined;
  let numbers = 0;
  const need = () => {
    if (meters === undefined) throw new Error('no store yet');
    return meters;
  };
  return {
    tracking(clock) {
      meters = meteredTable(clock);
      const store = createTrackingStore({ table: meters.table, clock });
      const record = store.recordControlNumber.bind(store);
      const table = meters.table;
      store.recordControlNumber = async (...args) => {
        numbers++;
        for (; extra > 0; extra--) await table.put({ PK: `T#${TENANT}#EXTRA`, SK: `X#${extra}` });
        return record(...args);
      };
      return store;
    },
    pipeline: () => need().pipeline,
    poll: () => need().poll,
    controlNumbers: () => numbers,
    reset() {
      need().pipeline.reset();
      need().poll.reset();
      numbers = 0;
    },
  };
}

/**
 * REQ-TRK-002 as amended by CR-031: 28 write units for a single-document file and 15 per document in a
 * file of 500, plus 2 for each control number. The inbound control numbers recorded for duplicate
 * detection count as control numbers too (Q-281).
 */
export function writeBudget(documents: 1 | 500, controlNumbers: number): number {
  return (documents === 1 ? 28 : 15 * documents) + 2 * controlNumbers;
}

/**
 * The REQ-TRK-002 check of AC5: the flow's own writes within `writeBudget`, and the poll's channel state
 * within 4 units, paid once per poll and outside the per-file budget (Q-281).
 */
export function expectWithinBudget(meter: Metered, documents: 1 | 500): void {
  // The interchange number and one message number per document (REQ-ENV-004).
  const numbers = meter.controlNumbers();
  expect(numbers).toBe(1 + documents);
  expect(meter.pipeline().units).toBeLessThanOrEqual(writeBudget(documents, numbers));
  expect(meter.poll().units).toBeLessThanOrEqual(4);
}

/**
 * Hands every batch to the handler twice, with the same message ids, as a queue that duplicates every
 * message: both at the same time, or the second after the first has finished.
 */
export function twice(
  handlers: Record<QueueName, JobHandler>,
  mode: 'parallel' | 'serial',
): Record<QueueName, JobHandler> {
  const double =
    (handler: JobHandler): JobHandler =>
    async (batch) => {
      const [a, b] =
        mode === 'parallel'
          ? await Promise.all([handler(batch), handler(batch)])
          : [await handler(batch), await handler(batch)];
      return [...new Set([...a, ...b])];
    };
  return {
    ingest: double(handlers.ingest),
    process: double(handlers.process),
    flush: double(handlers.flush),
    deliver: double(handlers.deliver),
    large: double(handlers.large),
    webhook: double(handlers.webhook),
  };
}

/** What a flow left: artifacts by kind, stage and status, the delivered files and the runs. */
export async function outcomeOf(world: ScheduledWorld) {
  const fileIds = [
    ...new Set(
      world.jobs.filter(({ queue }) => queue === 'process').map(({ job }) => job.artifactId),
    ),
  ];
  const files = await Promise.all(fileIds.map((id) => artifact(world, id)));
  const below = (await Promise.all(fileIds.map((id) => descendants(world, id)))).flat();
  const shape = [...files, ...below]
    .map((a) => `${a.kind}/${a.direction}/${a.stage}/${a.status}`)
    .sort();
  const runs = await Promise.all(runIdsOf(world).map((id) => runOf(world, id)));
  return {
    artifacts: shape,
    ids: new Set([...files, ...below].map((a) => a.id)).size,
    sent: atStage(below, 'sent').length,
    outputs: Object.values(await filesIn(world.folders.out)).sort(),
    runs: runs.map(({ trigger, status, counts, open }) => ({ trigger, status, counts, open })),
    tenant: TENANT,
  };
}
