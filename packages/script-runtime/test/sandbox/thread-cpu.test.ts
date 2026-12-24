import type { ScriptHost, ScriptLimits, ScriptSession } from '@spur/ports';
import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost, mapping, scriptInput } from '@spur/ports/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CPU_PUBLISH_INTERVAL_MILLIS,
  SIGNAL_CPU_MICROS,
  SIGNAL_SLOTS,
} from '../../src/sandbox/protocol.ts';
import {
  type CpuSource,
  createQuickJsRuntimeForTests,
  type QuickJsRuntimeOptions,
  WALL_CLOCK_ALLOWANCE_MILLIS,
  wallClockDeadlineMillis,
  workerCounts,
} from '../../src/sandbox/runtime.ts';
import { compileBundle } from '../sandbox-helpers.ts';

// WP-529b: the mapping's cpuMillis (REQ-SCR-003) is the worker thread's own CPU time, published
// through the signal buffer (Q-288); the wall-clock kill (Q-237) is a backstop at Q-292's allowance.

const sessions: ScriptSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});

async function open(
  limits: Partial<ScriptLimits>,
  options: QuickJsRuntimeOptions = {},
  cpuSource?: CpuSource,
) {
  const runtime = createQuickJsRuntimeForTests(
    options,
    cpuSource === undefined ? {} : { cpuSource },
  );
  const session = await runtime.open({ ...DEFAULT_SCRIPT_LIMITS, ...limits });
  sessions.push(session);
  return session;
}

const ROOT = '    return ctx.newDoc();';
const run = async (session: ScriptSession, body: string, host: ScriptHost = fakeScriptHost()) =>
  session.run(await compileBundle(mapping(body)), scriptInput(), host);

/** A host whose sync code lookup moves the injected clock by `millis`: wall time passes. */
function clockJumpingHost(clock: { now: number }, millis: number): ScriptHost {
  const host = fakeScriptHost();
  const lookup = host.codes.lookup;
  host.codes.lookup = (list, key, column) => {
    clock.now += millis;
    return lookup(list, key, column);
  };
  return host;
}

const expectNothingKept = (result: Awaited<ReturnType<ScriptSession['run']>>) => {
  expect(result.outputs).toEqual([]);
  expect(result.emitted).toEqual([]);
  expect(result.chained).toEqual([]);
  expect(result.sideEffects).toEqual({ counters: [], state: [] });
};

describe('WP-529b thread CPU budget', () => {
  it('REQ-SCR-003 Q-288 the signal buffer holds a thread CPU slot', () => {
    expect(SIGNAL_CPU_MICROS).toBe(2);
    expect(SIGNAL_SLOTS).toBe(3);
    expect(CPU_PUBLISH_INTERVAL_MILLIS).toBeGreaterThan(0);
  });

  it('REQ-SCR-003 Q-292 the wall-clock backstop is twice cpuMillis, at least cpuMillis plus 500 ms', () => {
    expect(WALL_CLOCK_ALLOWANCE_MILLIS).toBe(500);
    expect(wallClockDeadlineMillis(200)).toBe(700);
    expect(wallClockDeadlineMillis(500)).toBe(1_000);
    expect(wallClockDeadlineMillis(1_000)).toBe(2_000);
    expect(wallClockDeadlineMillis(5_000)).toBe(10_000);
  });

  it('REQ-SCR-003 AC1 a busy loop ends MAPPING_TIMEOUT once its thread CPU passes cpuMillis, within one check interval', async () => {
    const cpuMillis = 1_000;
    // The injected timer stands still, so only the CPU source can end the run.
    const clock = { now: 0 };
    let reads = 0;
    let overAt = Number.NaN;
    const session = await open({ cpuMillis }, { timer: () => clock.now }, () => {
      reads += 1;
      if (reads < 5) return 0;
      if (Number.isNaN(overAt)) overAt = performance.now();
      return cpuMillis + 1;
    });
    const result = await run(session, `    ctx.counters.next('seq');\n    for (;;) {}\n${ROOT}`);
    const returned = performance.now();
    expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_TIMEOUT' });
    expect((result.outcome as { message: string }).message).toMatch(/cpuMillis/);
    expectNothingKept(result);
    // Interrupted in the tick that saw the budget pass; QuickJS stops at its next poll.
    expect(returned - overAt).toBeLessThan(250);
  });

  it('REQ-SCR-003 Q-288 AC2 a starved thread under its CPU budget ends ok', async () => {
    const cpuMillis = 1_000;
    const clock = { now: 0 };
    // 1.5 s of wall time pass (past cpuMillis, short of the 2 s backstop); the thread used 10 ms.
    const session = await open({ cpuMillis }, { timer: () => clock.now }, () => 10);
    const result = await run(
      session,
      `    ctx.codes.lookup('units', 'PCE');\n${ROOT}`,
      clockJumpingHost(clock, 1_500),
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.outputs).toHaveLength(1);
  });

  it('REQ-SCR-003 Q-288 AC3 the memory bomb ends MAPPING_MEMORY when wall time, not thread CPU, passes cpuMillis', async () => {
    const cpuMillis = 1_000;
    const clock = { now: 0 };
    const session = await open({ cpuMillis }, { timer: () => clock.now }, () => 10);
    const result = await run(
      session,
      `    ctx.codes.lookup('units', 'PCE');
    const all: string[] = [];
    for (let i = 0; ; i++) all.push(String(i).repeat(1_000_000));
${ROOT}`,
      clockJumpingHost(clock, 1_500),
    );
    expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_MEMORY' });
    expectNothingKept(result);
  });

  it('REQ-SCR-003 Q-237 Q-292 AC4 a long native call is terminated by the backstop and the session recovers', async () => {
    const cpuMillis = 200;
    // The CPU source never passes the budget: only the wall-clock backstop can end the run.
    const session = await open({ cpuMillis }, {}, () => 0);
    await expect(run(session, ROOT)).resolves.toMatchObject({ outcome: { kind: 'ok' } });
    const before = workerCounts();
    const started = performance.now();
    const result = await run(
      session,
      `    ctx.counters.next('seq');
    const text = '[' + '1,'.repeat(1_000_000) + '1]';
    for (let i = 0; i < 800; i++) JSON.parse(text);
${ROOT}`,
    );
    expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_TIMEOUT' });
    expect(performance.now() - started).toBeGreaterThanOrEqual(wallClockDeadlineMillis(cpuMillis));
    expectNothingKept(result);
    await vi.waitFor(() => expect(workerCounts().live).toBe(before.live - 1));
    await expect(run(session, ROOT)).resolves.toMatchObject({ outcome: { kind: 'ok' } });
    expect(workerCounts()).toEqual({ started: before.started + 1, live: before.live });
  });

  it('REQ-SCR-003 Q-248 AC5 awaiting an async host read is charged to neither the CPU budget nor the backstop', async () => {
    const cpuMillis = 100;
    const pause = wallClockDeadlineMillis(cpuMillis) + 100;
    const host = fakeScriptHost({ state: [{ namespace: 'n', key: 'k', value: 1, version: 1 }] });
    const get = host.state.get;
    host.state.get = async (namespace, key) => {
      await new Promise((resolve) => setTimeout(resolve, pause));
      return get(namespace, key);
    };
    // The default source, recorded: the real thread CPU the host read.
    const seen: number[] = [];
    const session = await open({ cpuMillis }, {}, (millis) => {
      seen.push(millis);
      return millis;
    });
    const before = workerCounts();
    const started = performance.now();
    const result = await run(session, `    ctx.state.get('n', 'k');\n${ROOT}`, host);
    expect(performance.now() - started).toBeGreaterThanOrEqual(pause);
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(workerCounts().started).toBe(before.started);
    expect(Math.max(...seen)).toBeLessThan(cpuMillis);
  });

  it('REQ-SCR-003 Q-288 AC6 the real threadCpuUsage path writes a rising value that the host reads', async () => {
    const cpuMillis = 300;
    const seen: number[] = [];
    // Wall time stands still: the run ends only on the thread CPU the worker published.
    const session = await open({ cpuMillis }, { timer: () => 0 }, (millis) => {
      seen.push(millis);
      return millis;
    });
    const result = await run(session, `    for (;;) {}\n${ROOT}`);
    expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_TIMEOUT' });
    const positive = seen.filter((m) => m > 0);
    expect(new Set(positive).size).toBeGreaterThan(3);
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1] as number);
    }
    expect(seen.at(-1)).toBeGreaterThan(cpuMillis);
    // The value is microseconds of CPU, read as milliseconds: well short of a wall-clock reading.
    expect(seen.at(-1)).toBeLessThan(cpuMillis + 1_000);
  });
});
