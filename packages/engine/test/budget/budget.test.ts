// Whole-pipeline budgets on the memory adapter set (WP-309b): write units per document (REQ-TRK-002)
// and no duplicates under a queue that delivers every message twice (NFR-09).
import { describe, expect, it } from 'vitest';
import { interchange, ordersMessage } from '../parse/support.ts';
import { type ScheduledWorld, scheduledWorld, tick, workerHandlers } from '../runs/support.ts';
import { expectWithinBudget, metered, outcomeOf, twice, writeBudget } from './support.ts';

const fileOf = (documents: number): string =>
  interchange(Array.from({ length: documents }, (_, i) => ordersMessage(`${i + 1}`)));

type Delivery = 'once' | 'parallel' | 'serial';

/** Runs every queue until nothing is due, each message delivered once or twice. */
async function drain(world: ScheduledWorld, duplicate: Delivery): Promise<void> {
  const handlers = workerHandlers(world.deps);
  const used = duplicate === 'once' ? handlers : twice(handlers, duplicate);
  const { queue, clock } = world.adapters;
  for (let round = 0; round < 8; round++) {
    while ((await queue.pump(used)) > 0);
    // Messages that failed, such as a tick whose own poll still ran, come back.
    clock.advanceSeconds(queue.visibilityTimeoutSeconds + 1);
  }
}

/** One tick that finds one file of `documents` documents, metered from the tick to delivery. */
async function pollOne(documents: 1 | 500, extraWrites = 0) {
  const meter = metered({ extraWrites });
  const world = await scheduledWorld({ tracking: meter.tracking });
  await world.drop('orders.edi', fileOf(documents));
  meter.reset();
  await tick(world);
  await drain(world, 'once');
  return { world, meter };
}

describe('REQ-TRK-002 write budget, all stages included', () => {
  it.each([1, 500] as const)(
    'REQ-TRK-002 AC5 a polled file of %i documents with merge none stays within budget',
    async (documents) => {
      const { world, meter } = await pollOne(documents);
      const outcome = await outcomeOf(world);
      expect(outcome.sent).toBe(documents);
      expect(outcome.runs).toEqual([
        {
          trigger: 'schedule',
          status: 'ok',
          counts: { pending: 0, ok: 1 + 3 * documents, error: 0 },
          open: undefined,
        },
      ]);
      expectWithinBudget(meter, documents);
    },
    60_000,
  );

  it('REQ-TRK-002 AC5 the budget check fails when the flow writes one unit above budget', async () => {
    expect(writeBudget(1, 2)).toBe(32);
    expect(writeBudget(500, 501)).toBe(8_502);
    const { meter: exact } = await pollOne(1);
    const { world, meter: over } = await pollOne(1, 1);
    // The extra write changes nothing else: the file is still sent and its run is ok.
    expect(await outcomeOf(world)).toMatchObject({ sent: 1, runs: [{ status: 'ok' }] });
    expect(over.pipeline().units).toBe(exact.pipeline().units + 1);
    expect(over.poll().units).toBe(exact.poll().units);
    // The single-document flow measures exactly its budget, so one unit more fails the check.
    expect(exact.pipeline().units).toBe(writeBudget(1, 2));
    expect(() => expectWithinBudget(exact, 1)).not.toThrow();
    expect(() => expectWithinBudget(over, 1)).toThrow();
  });
});

describe('NFR-09 duplicate delivery', () => {
  async function flow(duplicate: Delivery, documents: number[]) {
    const world = await scheduledWorld();
    for (const [i, n] of documents.entries()) await world.drop(`f${i}.edi`, fileOf(n));
    await tick(world);
    await drain(world, duplicate);
    await tick(world);
    await drain(world, duplicate);
    expect(world.adapters.queue.deadLetters('ingest')).toEqual([]);
    expect(world.adapters.queue.deadLetters('process')).toEqual([]);
    expect(world.adapters.queue.deadLetters('deliver')).toEqual([]);
    return outcomeOf(world);
  }

  it('NFR-09 REQ-ENG-003 AC6 with every message delivered twice a single-document file ends the same', async () => {
    const once = await flow('once', [1]);
    expect(await flow('parallel', [1])).toEqual(once);
    expect(await flow('serial', [1])).toEqual(once);
    expect(once.ids).toBe(once.artifacts.length);
    expect(once.outputs).toHaveLength(1);
  });

  it('NFR-09 REQ-ENG-003 AC6 with every message delivered twice a poll of several files ends the same', async () => {
    const once = await flow('once', [1, 3, 500]);
    expect(await flow('parallel', [1, 3, 500])).toEqual(once);
    expect(once.ids).toBe(once.artifacts.length);
    expect(once.outputs).toHaveLength(504);
    expect(once.runs).toHaveLength(1);
  }, 120_000);
});
