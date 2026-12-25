import { TestClock } from '@spur/adapters-local';
import type { Job, JobQueue, QueueName, TrackingStore } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.ts';
import {
  delayingQueue,
  HeldSends,
  MAX_ADVANCE_SECONDS,
  MIN_HOLD_MS,
  OffsetClock,
  tenantSweeps,
} from '../src/clock.ts';
import { spawnWorker, type WorkerLogLine } from '../src/local/child.ts';
import { type ApiControl, stackOpener, type WorkerControl } from '../src/local/stack.ts';
import type { TenantWorker } from '../src/local/target.ts';
import { runSteps, type StepEnv } from '../src/steps.ts';
import { type Session, SetupError } from '../src/target.ts';
import { fakeTarget, tempRoot, v2, writeScenario } from './helpers.ts';

const FAKE_CHILD = new URL('./fixtures/worker-child/fake-child.ts', import.meta.url);
const T0 = Date.parse('2026-12-25T10:00:00.000Z');
const job = (stage: string) => ({ stage }) as unknown as Job;

/** A queue that records what it sends; `failures` sends fail first. */
function recordingQueue(failures = 0) {
  const sent: { queue: QueueName; jobs: Job[]; opts: unknown }[] = [];
  let failing = failures;
  const queue: JobQueue = {
    async send(q, jobs, opts) {
      if (failing > 0) {
        failing--;
        throw new Error('down');
      }
      sent.push({ queue: q, jobs, opts });
    },
  };
  return { queue, sent };
}

/** Held sends on a scenario clock over a test clock, with a test clock for real time too. */
function held(options: { failures?: number; minHoldMs?: number } = {}) {
  const real = new TestClock(new Date(T0));
  const clock = new OffsetClock(0, real);
  const inner = recordingQueue(options.failures);
  const warnings: string[] = [];
  const sends = new HeldSends(clock, {
    realClock: real,
    minHoldMs: options.minHoldMs ?? 1_000,
    warn: (event) => void warnings.push(event),
  });
  const queue = sends.wrap(inner.queue);
  return { real, clock, sends, queue, sent: inner.sent, warnings };
}

describe('the scenario clock (WP-314o deliverables 1 and 2)', () => {
  it('WP-314o REQ-CON-006 the offset clock is the system time plus every advance, and never moves back', () => {
    const real = new TestClock(new Date(T0));
    const clock = new OffsetClock(0, real);
    expect(clock.now().getTime()).toBe(T0);
    clock.advance(3_700);
    expect(clock.now().getTime()).toBe(T0 + 3_700_000);
    real.advance(1_000);
    clock.advance(0.5);
    expect(clock.now().getTime()).toBe(T0 + 3_701_500);
    expect(clock.offsetMs).toBe(3_700_500);
    for (const bad of [0, -1, MAX_ADVANCE_SECONDS + 1, Number.NaN]) {
      expect(() => clock.advance(bad)).toThrow(RangeError);
    }
    // A worker child's clock takes the runner's offset, never a lower one.
    const child = new OffsetClock(0, real);
    child.setOffset(5_000);
    child.setOffset(1_000);
    expect(child.offsetMs).toBe(5_000);
  });

  it('WP-314o a send without delay goes straight to the queue; one with delaySeconds is held', async () => {
    const inner = recordingQueue();
    const holds: [QueueName, number][] = [];
    const queue = delayingQueue(
      inner.queue,
      async (q, _jobs, delay) => void holds.push([q, delay]),
    );
    await queue.send('process', [job('a')]);
    await queue.send('process', [job('b')], { delaySeconds: 0 });
    await queue.send('deliver', [job('c')], { delaySeconds: 60 });
    expect(inner.sent.map((s) => [s.queue, s.opts])).toEqual([
      ['process', undefined],
      ['process', undefined],
    ]);
    expect(holds).toEqual([['deliver', 60]]);
  });
});

describe('held sends (WP-314o deliverable 3)', () => {
  it('WP-314o AC2 REQ-ENG-006 a retry held for 60 s is sent, without delay, by a clock step past it and not before', async () => {
    const h = held();
    await h.queue.send('deliver', [job('retry')], { delaySeconds: 60 });
    expect(h.sends.size).toBe(1);
    h.real.advance(2_000);
    await h.sends.release();
    expect(h.sent).toEqual([]);
    h.clock.advance(50);
    await h.sends.release();
    expect(h.sent).toEqual([]);
    h.clock.advance(40);
    await h.sends.release();
    expect(h.sent).toEqual([{ queue: 'deliver', jobs: [job('retry')], opts: undefined }]);
    expect(h.sends.size).toBe(0);
    h.sends.close();
  });

  it('WP-314o AC2 held sends go out in due order, never sooner than the real-time floor after their hold', async () => {
    const h = held();
    await h.queue.send('flush', [job('late')], { delaySeconds: 120 });
    await h.queue.send('deliver', [job('early')], { delaySeconds: 30 });
    // The lease of the run that sent them may still be held: the floor keeps them back.
    h.clock.advance(600);
    await h.sends.release();
    expect(h.sent).toEqual([]);
    h.real.advance(1_000);
    await h.sends.release();
    expect(h.sent.map((s) => s.jobs[0])).toEqual([job('early'), job('late')]);
    h.sends.close();
  });

  it('WP-314o a held send comes due in real time by its timer, as the queue delay would end', async () => {
    const clock = new OffsetClock();
    const inner = recordingQueue();
    const sends = new HeldSends(clock, { minHoldMs: 0 });
    await sends.wrap(inner.queue).send('deliver', [job('d')], { delaySeconds: 0.05 });
    expect(inner.sent).toEqual([]);
    for (let i = 0; i < 50 && inner.sent.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(inner.sent.map((s) => s.queue)).toEqual(['deliver']);
    sends.close();
  });

  it('WP-314o a release that fails keeps the send held and tries again; a closed holder drops all and refuses more', async () => {
    const h = held({ failures: 1 });
    await h.queue.send('deliver', [job('a')], { delaySeconds: 30 });
    h.clock.advance(60);
    h.real.advance(1_000);
    await h.sends.release();
    expect(h.sent).toEqual([]);
    expect(h.sends.size).toBe(1);
    expect(h.warnings).toEqual(['holdout.held_send_failed']);
    h.real.advance(1_000);
    await h.sends.release();
    expect(h.sent.map((s) => s.jobs[0])).toEqual([job('a')]);

    await h.queue.send('deliver', [job('b')], { delaySeconds: 30 });
    h.sends.close();
    expect(h.sends.size).toBe(0);
    await expect(h.queue.send('deliver', [job('c')], { delaySeconds: 30 })).rejects.toThrow(
      'the scenario has ended',
    );
    await expect(new HeldSends(new OffsetClock()).hold('deliver', [job('d')], 30)).rejects.toThrow(
      'no queue',
    );
  });
});

describe("the worker's housekeeping sweeps (WP-314o, SPEC-Q-605)", () => {
  it("WP-314o AC3 the sweeps' all-tenant lists keep the scenario tenant's items only; other methods are the store's", async () => {
    const page = {
      items: [
        { tenantId: 't1', id: 'a' },
        { tenantId: 't2', id: 'b' },
      ],
      cursor: 'c',
    };
    const store = {
      listAckDue: async () => page,
      listExpiredLeases: async () => page,
      listStaleQueued: async () => page,
      listStaleMergeFiles: async () => page,
      getArtifact: async (tenantId: string, id: string) => ({ tenantId, id }),
    } as unknown as TrackingStore;
    const scoped = tenantSweeps(store, 't1');
    for (const list of [
      scoped.listAckDue('2026122510', 0),
      scoped.listExpiredLeases(0, 'x'),
      scoped.listStaleQueued(0, 'x'),
      scoped.listStaleMergeFiles(0, 'x'),
    ]) {
      expect(await list).toEqual({ items: [{ tenantId: 't1', id: 'a' }], cursor: 'c' });
    }
    expect(await scoped.getArtifact('t2', 'b')).toEqual({ tenantId: 't2', id: 'b' });
  });
});

/** Fake stack parts that keep each stack's API control and worker clock calls. */
function clockParts() {
  const apis: ApiControl[] = [];
  const workers: { control: WorkerControl; offsets: number[]; passes: number }[] = [];
  return {
    apis,
    workers,
    parts: {
      async startApi(_env: Record<string, string | undefined>, control: ApiControl) {
        apis.push(control);
        return { base: 'http://127.0.0.1:4100', close: async () => {} };
      },
      async startWorker(
        _env: Record<string, string | undefined>,
        _tenantId: string,
        control: WorkerControl,
      ): Promise<TenantWorker> {
        const record = { control, offsets: [] as number[], passes: 0 };
        workers.push(record);
        return {
          stop: async () => {},
          artifacts: async () => [],
          setClockOffset: async (ms) => void record.offsets.push(ms),
          housekeeping: async () => void record.passes++,
        };
      },
      deleteQueues: async () => {},
    },
  };
}

describe('clock control per scenario stack (WP-314o deliverables 1, 3 and 4)', () => {
  it("WP-314o AC3 two scenario stacks: one advancing its clock moves its API, worker and held sends, never the other's", async () => {
    const fake = clockParts();
    const open = stackOpener({}, fake.parts);
    const [a, b] = [await open('a'), await open('b')];
    await a.startWorker('ta');
    await b.startWorker('tb');
    const [apiA, apiB] = fake.apis as [ApiControl, ApiControl];
    const [workerA, workerB] = fake.workers as [
      (typeof fake.workers)[number],
      (typeof fake.workers)[number],
    ];
    expect(workerA.control.clockOffsetMs).toBe(0);
    // Each stack's API queue and worker hand their delayed sends to that stack's holder.
    const innerA = recordingQueue();
    const innerB = recordingQueue();
    const queueA = apiA.queue(innerA.queue);
    const queueB = apiB.queue(innerB.queue);
    await workerA.control.hold('deliver', [job('a')], 60);
    await queueB.send('deliver', [job('b')], { delaySeconds: 60 });
    await queueA.send('ingest', [job('now')]);
    expect(innerA.sent.map((s) => s.jobs[0])).toEqual([job('now')]);

    const before = apiB.clock.now().getTime();
    await a.advanceClock?.(3_700);
    expect(apiA.clock.now().getTime() - Date.now()).toBeGreaterThan(3_699_000);
    expect(Math.abs(apiB.clock.now().getTime() - before)).toBeLessThan(1_000);
    expect(workerA.offsets).toEqual([3_700_000]);
    expect(workerB.offsets).toEqual([]);
    // The held send of A waits out its real-time floor, then goes; B's stays held.
    await new Promise((r) => setTimeout(r, MIN_HOLD_MS + 100));
    await a.advanceClock?.(1);
    expect(innerA.sent.map((s) => s.jobs[0])).toEqual([job('now'), job('a')]);
    expect(innerB.sent).toEqual([]);

    await a.housekeeping?.();
    expect([workerA.passes, workerB.passes]).toEqual([1, 0]);
    await a.close();
    await b.close();
    await expect(a.advanceClock?.(1)).rejects.toThrow('closed');
    await expect(b.housekeeping?.()).rejects.toThrow('closed');
  }, 20_000);

  it('WP-314o a restarted worker starts with the clock advanced so far', async () => {
    const fake = clockParts();
    const stack = await stackOpener({}, fake.parts)('a');
    await expect(stack.housekeeping?.()).rejects.toThrow('has not started');
    await stack.advanceClock?.(120);
    await stack.startWorker('t');
    expect(fake.workers[0]?.control.clockOffsetMs).toBe(120_000);
    await stack.close();
  });
});

describe('the worker child process under clock control (WP-314o deliverables 1, 3 and 4)', () => {
  it('WP-314o a child starts with the offset, takes new offsets and runs housekeeping over IPC; its delayed sends reach the runner', async () => {
    const lines: WorkerLogLine[] = [];
    const worker = await spawnWorker(process.env, 'tenant-1', {
      script: FAKE_CHILD,
      clockOffsetMs: 60_000,
      onLog: (l) => lines.push(l),
    });
    await worker.setClockOffset(120_000);
    await worker.housekeeping();
    await worker.stop();
    expect(lines.filter((l) => l.event === 'clock.offset').map((l) => l.offset)).toEqual([
      60_000, 120_000,
    ]);

    const holds: [string, unknown[], number][] = [];
    const holder = await spawnWorker(process.env, 'holder', {
      script: FAKE_CHILD,
      onHold: async (queue, jobs, delay) => void holds.push([queue, jobs, delay]),
    });
    await holder.housekeeping();
    expect(holds).toEqual([['deliver', [{ stage: 'deliver' }], 60]]);
    await holder.stop();
    // Without a holder, the delayed send fails in the worker.
    const unheld = await spawnWorker(process.env, 'holder', { script: FAKE_CHILD });
    await expect(unheld.housekeeping()).rejects.toThrow('the housekeeping pass failed: Error');
    await unheld.stop();
    const broken = await spawnWorker(process.env, 'broken', { script: FAKE_CHILD });
    await expect(broken.housekeeping()).rejects.toThrow('the housekeeping pass failed: SpurError');
    await broken.stop();
    await expect(broken.setClockOffset(1)).rejects.toThrow('exited');
  });
});

/** A step environment on a session; time is not read by these steps. */
function stepEnv(session: Partial<Session>, target?: 'local' | 'aws'): StepEnv {
  return {
    session: { tenantId: 't', outboundChannels: [], ...session } as Session,
    file: async () => new Uint8Array(),
    now: () => 0,
    sleep: async () => {},
    pollMs: 10,
    deadline: 60_000,
    captures: new Map(),
    target,
  };
}

describe('clock and housekeeping steps (WP-314o deliverables 2, 4 and 5)', () => {
  const clock = { do: 'clock', advanceSeconds: 3_700 } as const;
  const housekeeping = { do: 'housekeeping' } as const;
  const steps = [clock, housekeeping];

  it('WP-314o AC1 a clock step moves the session clock and a housekeeping step waits for the pass', async () => {
    const calls: string[] = [];
    const session = {
      advanceClock: async (s: number) => void calls.push(`clock ${s}`),
      housekeeping: async () => {
        await new Promise((r) => setTimeout(r, 20));
        calls.push('housekeeping done');
      },
    };
    expect(await runSteps(stepEnv(session, 'local'), steps)).toBeUndefined();
    expect(calls).toEqual(['clock 3700', 'housekeeping done']);
  });

  it('WP-314o CR-037 decision point 5 on target aws, clock and housekeeping steps fail by name', async () => {
    const session = { advanceClock: async () => {}, housekeeping: async () => {} };
    expect(await runSteps(stepEnv(session, 'aws'), steps)).toEqual({
      step: 1,
      symptom: 'step 1 (clock): not available on target aws',
    });
    expect(await runSteps(stepEnv(session, 'aws'), [housekeeping])).toEqual({
      step: 1,
      symptom: 'step 1 (housekeeping): not available on target aws',
    });
  });

  it('WP-314o a target without clock control, or a failing pass, fails the step with a safe symptom', async () => {
    expect(await runSteps(stepEnv({}), steps)).toEqual({
      step: 1,
      symptom: 'step 1 (clock): clock steps are not available on this target',
    });
    expect(await runSteps(stepEnv({}), [housekeeping])).toMatchObject({
      symptom: 'step 1 (housekeeping): housekeeping is not available on this target',
    });
    const failing = {
      advanceClock: async () => {
        throw new SetupError('moving the scenario clock failed');
      },
      housekeeping: async () => {
        throw new Error('value-never-printed');
      },
    };
    expect(await runSteps(stepEnv(failing), steps)).toMatchObject({
      symptom: 'step 1 (clock): moving the scenario clock failed',
    });
    expect(await runSteps(stepEnv(failing), [housekeeping])).toMatchObject({
      symptom: 'step 1 (housekeeping): unexpected error (see the stack logs)',
    });
  });
});

describe('clock steps at load (WP-314o AC4)', () => {
  async function cli(advanceSeconds: unknown) {
    const root = await tempRoot();
    await writeScenario(
      root,
      'clock',
      v2({
        steps: [
          { do: 'drop', channel: 'in', file: 'inbound/orders.edi' },
          { do: 'clock', advanceSeconds },
        ],
      }),
    );
    const err: string[] = [];
    const code = await main(['run', '--scenarios', root], {
      env: {},
      out: () => {},
      err: (t) => err.push(t),
      target: async () => fakeTarget(),
    });
    return { code, err: err.join('') };
  }

  it('WP-314o AC4 a clock step of 0, a negative value or more than 30 days is rejected at load (exit 2)', async () => {
    for (const bad of [0, -60, MAX_ADVANCE_SECONDS + 1, '60']) {
      const { code, err } = await cli(bad);
      expect(code).toBe(2);
      expect(err).toContain('advanceSeconds');
    }
    // 30 days is allowed; the fake target has no clock, so the scenario fails, it is not invalid.
    expect((await cli(MAX_ADVANCE_SECONDS)).code).toBe(1);
  });
});
