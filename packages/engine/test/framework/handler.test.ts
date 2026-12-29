import { readdirSync, readFileSync } from 'node:fs';
import { asDocumentJob, SpurError } from '@spur/domain';
import type { JobQueue, TrackingStore } from '@spur/ports';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATTEMPT_LIMIT,
  createQueueHandler,
  defineStageHandler,
  LEASE_SECONDS,
  type StageOutcome,
} from '../../src/index.ts';
import {
  createWorld,
  drain,
  events,
  fanOut,
  jobFor,
  newFile,
  received,
  stage,
  TENANT,
  TRACE_ID,
  TRACEPARENT,
  type World,
} from './support.ts';

let world: World;
beforeEach(async () => {
  world = await createWorld();
});

const artifact = (id: string) => world.adapters.tracking.getArtifact(TENANT, id);
const messages = () => world.lines.map((l) => l.message);

describe('job message validation', () => {
  it.each([
    ['an unknown key', { 'PO-SECRET': 'PO-SECRET' }],
    ['a bad traceparent', { traceparent: 'PO-SECRET' }],
    ['a missing field', { runId: undefined }],
  ])('REQ-ENG-002 REQ-CON-003 AC1 %s is logged without payload and not retried', async (_, bad) => {
    const id = await newFile(world);
    const run = vi.fn(async (): Promise<StageOutcome> => ({}));
    const handler = defineStageHandler(stage(run), world.deps);
    expect(await handler([received({ ...jobFor(id), ...bad })])).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect((await artifact(id))?.status).toBe('queued');
    expect(messages()).toEqual(['job.invalid']);
    expect(world.lines[0]).toMatchObject({ level: 'error', tenantId: TENANT, artifactId: id });
    expect(JSON.stringify(world.lines)).not.toContain('PO-SECRET');
  });

  it('REQ-CON-003 AC1 a message that is not an object is dropped with null correlation', async () => {
    const handler = defineStageHandler(
      stage(async () => ({})),
      world.deps,
    );
    expect(await handler([received(null)])).toEqual([]);
    expect(world.lines[0]).toMatchObject({ tenantId: null, traceId: null, stage: null });
  });
});

describe('leases', () => {
  it('REQ-ENG-003 NFR-09 AC2 duplicate delivery in sequence runs the stage once', async () => {
    const id = await newFile(world);
    const body = fanOut(2);
    const handler = defineStageHandler(body, world.deps);
    expect(await handler([received(jobFor(id))])).toEqual([]);
    expect(await handler([received(jobFor(id), 2)])).toEqual([]);
    expect(body.runs()).toBe(1);
    expect(messages()).toEqual(['stage.done', 'job.duplicate']);
  });

  it('REQ-ENG-003 NFR-09 AC2 concurrent duplicate delivery runs the stage once', async () => {
    const id = await newFile(world);
    const body = fanOut(2);
    const handler = defineStageHandler(body, world.deps);
    const chunk = { index: 0, offset: 0, length: 1 };
    const both = await Promise.all([
      handler([received(jobFor(id, { chunk }))]),
      handler([received(jobFor(id, { chunk }))]),
    ]);
    expect(both).toEqual([[], []]);
    expect(body.runs()).toBe(1);
  });

  it('REQ-ENG-003 the stage body sees a five-minute lease', async () => {
    const id = await newFile(world);
    let lease: string | undefined;
    const handler = defineStageHandler(
      stage(async (ctx) => {
        lease = ctx.artifact.leaseUntil;
        expect(ctx.config.tenantId).toBe(TENANT);
        return {};
      }),
      world.deps,
    );
    const now = world.adapters.clock.now().getTime();
    await handler([received(jobFor(id))]);
    expect(lease).toBe(new Date(now + LEASE_SECONDS * 1000).toISOString());
  });

  it('REQ-ENG-003 REQ-ENG-004 AC3 a run that outlives its lease loses to the next one, with no duplicates', async () => {
    const id = await newFile(world);
    const body = fanOut(3);
    let slow = true;
    const handler = defineStageHandler(
      stage(async (ctx) => {
        const outcome = await body.run(ctx);
        if (slow) {
          slow = false;
          world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
          // Another worker takes the expired lease and finishes while this one still runs.
          expect(await handler([received(jobFor(id), 1, 'm2')])).toEqual([]);
        }
        return outcome;
      }),
      world.deps,
    );
    expect(await handler([received(jobFor(id))])).toEqual([]);
    expect(body.runs()).toBe(2);
    expect(messages()).toEqual(['stage.done', 'stage.lease_lost']);
    expect((await artifact(id))?.status).toBe('ok');
    expect((await world.adapters.tracking.listChildren(TENANT, id)).items).toHaveLength(3);
    expect(await events(world, id)).toHaveLength(1);
  });
});

describe('batches', () => {
  it('REQ-ENG-009 AC6 a batch of 10 where 3 and 7 fail returns exactly those two', async () => {
    const ids = await Promise.all(Array.from({ length: 10 }, () => newFile(world)));
    const bad = new Set([ids[2], ids[6]]);
    const handler = defineStageHandler(
      stage(async (ctx) => {
        if (bad.has(ctx.artifact.id)) throw new Error('boom');
        return {};
      }),
      world.deps,
    );
    const batch = ids.map((id, i) => received(jobFor(id), 1, `m${i + 1}`));
    expect(await handler(batch)).toEqual(['m3', 'm7']);
    const statuses = await Promise.all(ids.map(async (id) => (await artifact(id))?.status));
    expect(statuses.filter((s) => s === 'ok')).toHaveLength(8);
    // The failed ones gave their lease back, or the redelivery would be dropped.
    expect([statuses[2], statuses[6]]).toEqual(['queued', 'queued']);
  });

  it('REQ-ENG-009 AC9 jobs for 25 children go out as 10, 10 and 5', async () => {
    const id = await newFile(world);
    const send = vi.spyOn(world.adapters.queue, 'send');
    await defineStageHandler(fanOut(25), world.deps)([received(jobFor(id))]);
    expect(send.mock.calls.map(([, jobs]) => jobs.length)).toEqual([10, 10, 5]);
  });

  it('REQ-ENG-009 jobs with a delay go out apart from the others', async () => {
    const id = await newFile(world);
    const send = vi.spyOn(world.adapters.queue, 'send');
    const next = { queue: 'deliver', artifactId: id, stage: 'enveloped' } as const;
    const run = async () => ({ jobs: [next, { ...next, attempt: 2, delaySeconds: 60 }, next] });
    await defineStageHandler(stage(run), world.deps)([received(jobFor(id))]);
    expect(send.mock.calls.map(([, jobs, opts]) => [jobs.map((j) => j.attempt), opts])).toEqual([
      [[0, 0], undefined],
      [[2], { delaySeconds: 60 }],
    ]);
  });
});

describe('retries', () => {
  async function runToEnd(error: unknown): Promise<{ id: string; runs: number }> {
    const id = await newFile(world);
    const run = vi.fn(async (): Promise<StageOutcome> => {
      throw error;
    });
    await world.adapters.queue.send('process', [jobFor(id)]);
    await drain(world, defineStageHandler(stage(run), world.deps));
    expect(world.adapters.queue.deadLetters('process')).toEqual([]);
    return { id, runs: run.mock.calls.length };
  }

  it('REQ-ENG-007 AC7 a retryable failure is redelivered, then ends in error with an event', async () => {
    const { id, runs } = await runToEnd(new SpurError('CHANNEL_UNREACHABLE', 'No route to host'));
    expect(runs).toBe(ATTEMPT_LIMIT);
    const error = { code: 'CHANNEL_UNREACHABLE', message: 'No route to host' };
    expect(await artifact(id)).toMatchObject({ status: 'error', error });
    expect(await events(world, id)).toMatchObject([{ level: 'error', ...error }]);
    const errors = world.metrics.filter((m) => 'Errors' in m);
    expect(errors).toMatchObject([{ Errors: 1, Code: 'CHANNEL_UNREACHABLE', Stage: 'received' }]);
  });

  it('REQ-ENG-007 AC7 a retryable failure that clears up ends ok', async () => {
    const id = await newFile(world);
    let failures = 2;
    const run = async (): Promise<StageOutcome> => {
      if (failures-- > 0) throw new SpurError('CONFLICT', 'Counter moved');
      return {};
    };
    await world.adapters.queue.send('process', [jobFor(id)]);
    await drain(world, defineStageHandler(stage(run), world.deps));
    expect((await artifact(id))?.status).toBe('ok');
    expect(await events(world, id)).toEqual([]);
  });

  it('REQ-ENG-007 AC7 a non-retryable failure goes to error at once', async () => {
    const details = { segment: 'BGM' };
    const { id, runs } = await runToEnd(new SpurError('PARSE_SYNTAX', 'Bad segment', { details }));
    expect(runs).toBe(1);
    expect((await artifact(id))?.error).toEqual({
      code: 'PARSE_SYNTAX',
      message: 'Bad segment',
      details,
    });
    expect(await events(world, id)).toHaveLength(1);
  });

  it('REQ-CON-004 REQ-CON-008 an unknown error becomes INTERNAL and its message is kept nowhere', async () => {
    const { id, runs } = await runToEnd(new Error('PO-SECRET'));
    expect(runs).toBe(ATTEMPT_LIMIT);
    expect((await artifact(id))?.error?.code).toBe('INTERNAL');
    expect(JSON.stringify([world.lines, await artifact(id)])).not.toContain('PO-SECRET');
  });

  it.each([
    ['too large', { text: 'x'.repeat(5000) }],
    ['not JSON', { value: 1n }],
  ])('REQ-TRK-004 error details that are %s stay off the item', async (_, details) => {
    const { id } = await runToEnd(new SpurError('MAPPING_ERROR', 'Broken', { details }));
    expect((await artifact(id))?.error?.details).toEqual({ detailsOmitted: true });
  });

  it('REQ-ENG-007 a stage can end its artifact in error itself', async () => {
    const id = await newFile(world);
    const error = { code: 'MAPPING_FAILED', message: 'No quantity', tenantCode: 'NO_QTY' } as const;
    const handler = defineStageHandler(
      stage(async () => ({ status: 'error', error })),
      world.deps,
    );
    expect(await handler([received(jobFor(id))])).toEqual([]);
    expect(await artifact(id)).toMatchObject({ status: 'error', error });
    expect(world.metrics.some((m) => m.Code === 'MAPPING_FAILED')).toBe(true);
  });

  it('REQ-ENG-003 a lease that cannot be read fails the message', async () => {
    const id = await newFile(world);
    vi.spyOn(world.adapters.tracking, 'takeLease').mockRejectedValue(new Error('down'));
    const handler = defineStageHandler(
      stage(async () => ({})),
      world.deps,
    );
    expect(await handler([received(jobFor(id))])).toEqual(['m1']);
    expect(messages()).toEqual(['job.lease_failed']);
  });

  it('REQ-ENG-005 events that cannot be appended after the flip do not fail the message', async () => {
    const id = await newFile(world);
    vi.spyOn(world.adapters.tracking, 'appendEvents').mockRejectedValue(new Error('down'));
    expect(await defineStageHandler(fanOut(1), world.deps)([received(jobFor(id))])).toEqual([]);
    expect((await artifact(id))?.status).toBe('ok');
    expect(messages()).toEqual(['stage.events_lost', 'stage.done']);
  });
});

describe('status changes', () => {
  it('REQ-ENG-001 Q-023 AC3 a stage may end in discarded', async () => {
    const id = await newFile(world);
    const run = async () => ({ status: 'discarded' as const });
    await defineStageHandler(stage(run), world.deps)([received(jobFor(id))]);
    expect((await artifact(id))?.status).toBe('discarded');
  });

  it('REQ-ENG-001 AC8 a move goes through the domain table, before anything is written', async () => {
    const id = await newFile(world);
    vi.spyOn(world.adapters.tracking, 'commitSideEffects');
    vi.spyOn(world.adapters.tracking, 'takeLease').mockImplementationOnce(async () => {
      const found = await artifact(id);
      return found === null ? null : { ...found, status: 'ok' };
    });
    await defineStageHandler(fanOut(1), world.deps)([received(jobFor(id))]);
    expect(world.adapters.tracking.commitSideEffects).not.toHaveBeenCalled();
    expect((await world.adapters.tracking.listChildren(TENANT, id)).items).toEqual([]);
    expect(world.lines.some((l) => l.code === 'ILLEGAL_TRANSITION')).toBe(true);
  });

  it('REQ-ENG-001 AC8 an outcome whose error and status disagree is refused', async () => {
    const id = await newFile(world);
    const handler = defineStageHandler(
      stage(async () => ({ status: 'error' })),
      world.deps,
    );
    await handler([received(jobFor(id), ATTEMPT_LIMIT)]);
    expect((await artifact(id))?.error?.code).toBe('INTERNAL');
  });
});

describe('tracing, logs and metrics', () => {
  it('REQ-CON-008 AC10 outgoing jobs keep the trace id under a new parent id', async () => {
    const id = await newFile(world);
    const send = vi.spyOn(world.adapters.queue as JobQueue, 'send');
    await defineStageHandler(fanOut(2), world.deps)([received(jobFor(id))]);
    const parents = send.mock.calls.flatMap(([, jobs]) =>
      jobs.map((j) => asDocumentJob(j).traceparent),
    );
    expect(parents).toHaveLength(2);
    for (const traceparent of parents) {
      expect(traceparent).toMatch(new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-01$`));
      expect(traceparent).not.toBe(TRACEPARENT);
    }
  });

  it('REQ-CON-008 AC10 every log line has the five correlation fields', async () => {
    const id = await newFile(world);
    let fail = true;
    const handler = defineStageHandler(
      stage(async (ctx) => {
        ctx.log.info('info', { artifactId: 'spoofed' });
        ctx.log.warn('warn');
        ctx.log.error('error');
        if (fail) throw new Error('boom');
        return {};
      }),
      world.deps,
    );
    await handler([received(jobFor(id))]);
    fail = false;
    await handler([received(jobFor(id), 2)]);
    await handler([received(jobFor(id), 3)]);
    expect(world.lines).toHaveLength(9);
    const { tenantId, runId, stage: at } = jobFor(id);
    for (const line of world.lines) {
      expect(line).toMatchObject({ tenantId, runId, artifactId: id, stage: at, traceId: TRACE_ID });
    }
  });

  it('section 16 a stage run emits its duration as an EMF line in namespace Spur', async () => {
    const id = await newFile(world);
    const run = async () => {
      world.adapters.clock.advance(250);
      return {};
    };
    await defineStageHandler(stage(run), world.deps)([received(jobFor(id))]);
    expect(world.metrics).toEqual([
      {
        _aws: {
          Timestamp: world.adapters.clock.now().getTime(),
          CloudWatchMetrics: [
            {
              Namespace: 'Spur',
              Dimensions: [['Stage']],
              Metrics: [{ Name: 'StageDurationMs', Unit: 'Milliseconds' }],
            },
          ],
        },
        Stage: 'received',
        StageDurationMs: 250,
      },
    ]);
  });

  it('REQ-CON-006 AC12 no engine source reads the system time', () => {
    const src = new URL('../../src/', import.meta.url);
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' });
    const sources = files.filter((f) => f.endsWith('.ts'));
    expect(sources.length).toBeGreaterThan(5);
    for (const file of sources) {
      const text = readFileSync(new URL(file, src), 'utf8');
      expect(text, file).not.toMatch(/Date\.now|new Date\(\)|performance\.now/);
    }
  });
});

describe('several stages on one queue', () => {
  it('REQ-ENG-002 a job goes to the definition of its stage', async () => {
    const id = await newFile(world);
    const seen: string[] = [];
    const note = (name: string) => async () => {
      seen.push(name);
      return {};
    };
    const handler = createQueueHandler(
      'process',
      [stage(note('received')), stage(note('parsed'), 'parsed')],
      world.deps,
    );
    await handler([received(jobFor(id))]);
    expect(seen).toEqual(['received']);
    expect(await handler([received(jobFor(id, { stage: 'sent' }))])).toEqual(['m1']);
    expect(messages()).toContain('job.no_handler');
  });

  it('two definitions for one stage, or one on another queue, are refused', () => {
    const run = async () => ({});
    const make = (...d: ReturnType<typeof stage>[]) => createQueueHandler('process', d, world.deps);
    expect(() => make(stage(run), stage(run))).toThrow(SpurError);
    expect(() => make(stage(run, 'parsed', 'deliver'))).toThrow(SpurError);
  });
});

it('REQ-ENG-005 a stage that cannot be settled fails its message and stays leased', async () => {
  const id = await newFile(world);
  const tracking: TrackingStore = world.adapters.tracking;
  vi.spyOn(tracking, 'transitionStatus').mockRejectedValue(new Error('down'));
  const run = async () => {
    throw new Error('boom');
  };
  expect(await defineStageHandler(stage(run), world.deps)([received(jobFor(id))])).toEqual(['m1']);
  expect((await artifact(id))?.status).toBe('processing');
  expect(messages()).toEqual(['stage.unsettled']);
});
