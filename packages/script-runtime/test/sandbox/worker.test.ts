import type { ScriptHost, ScriptLimits, ScriptSession } from '@spur/ports';
import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost, mapping, scriptInput } from '@spur/ports/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQuickJsRuntime, type QuickJsRuntimeOptions } from '../../src/index.ts';
import {
  createQuickJsRuntimeForTests,
  MAX_STACK_BYTES,
  WALL_CLOCK_ALLOWANCE_MILLIS,
  WORKER_STACK_FACTOR,
  workerCounts,
  workerStackMb,
} from '../../src/sandbox/runtime.ts';
import { compileBundle } from '../sandbox-helpers.ts';

// WP-529: each session runs in a worker thread with a wall-clock kill (Q-237) and a stack large
// enough for QuickJS's own stackBytes check (Q-235).

const sessions: ScriptSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});

async function open(limits: Partial<ScriptLimits> = {}, options: QuickJsRuntimeOptions = {}) {
  const session = await createQuickJsRuntime(options).open({ ...DEFAULT_SCRIPT_LIMITS, ...limits });
  sessions.push(session);
  return session;
}

const ROOT = '    return ctx.newDoc();';
const ECHO = mapping(`    const out = ctx.newDoc();
    out.add('header', { orderNumber: inn.require('BGM', '1004') });
    return out;`);

/**
 * Q-237's case: 800 native calls that QuickJS cannot interrupt (about 40 s unbounded). The log
 * is its last bridge call before the native calls: a sync hop, made after the deadline started.
 */
const NATIVE_BOMB = mapping(`    ctx.counters.next('seq');
    ctx.state.set('ns', 'k', 1);
    ctx.log.info('before');
    const text = '[' + '1,'.repeat(1_000_000) + '1]';
    for (let i = 0; i < 800; i++) JSON.parse(text);
${ROOT}`);

const expectOk = async (session: ScriptSession, host: ScriptHost = fakeScriptHost()) => {
  const result = await session.run(await compileBundle(ECHO), scriptInput(), host);
  expect(result.outcome).toEqual({ kind: 'ok' });
  expect(result.outputs).toHaveLength(1);
};

describe('WP-529 worker-thread sessions', () => {
  it('REQ-SCR-003 Q-237 AC1 800 JSON.parse calls end as MAPPING_TIMEOUT within the wall-clock deadline plus 250 ms', async () => {
    const cpuMillis = 200;
    const session = await open({ cpuMillis });
    const bomb = await compileBundle(NATIVE_BOMB);
    // Warm: the worker is up and the timed window holds only the run.
    await expectOk(session);
    const before = workerCounts();
    const host = fakeScriptHost();
    // The host sees the log while the mapping runs: after the deadline started, before the native
    // calls. The window from there to the result holds the deadline, the kill decision and the
    // return, but not the sandbox setup or the worker's teardown, which `run` does not wait for.
    let lastHostCall = Number.NaN;
    host.log = () => {
      lastHostCall = performance.now();
    };
    const started = performance.now();
    const result = await session.run(bomb, scriptInput(), host);
    const returned = performance.now();
    expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_TIMEOUT' });
    expect((result.outcome as { message: string }).message).toMatch(/cpuMillis/);
    // The deadline is cpuMillis plus the named allowance: never killed before it, never long after.
    const deadline = cpuMillis + WALL_CLOCK_ALLOWANCE_MILLIS;
    expect(returned - started).toBeGreaterThanOrEqual(deadline);
    expect(returned - lastHostCall).toBeLessThan(deadline + 250);
    expect(result.outputs).toEqual([]);
    expect(result.emitted).toEqual([]);
    expect(result.chained).toEqual([]);
    expect(result.sideEffects).toEqual({ counters: [], state: [] });
    // The killed worker exits and the session runs its next document on a new one.
    await vi.waitFor(() => expect(workerCounts().live).toBe(before.live - 1));
    await expectOk(session);
    expect(workerCounts()).toEqual({ started: before.started + 1, live: before.live });
  });

  it('REQ-SCR-003 Q-237 the wall-clock allowance is a named constant and leaves out async host reads', async () => {
    expect(WALL_CLOCK_ALLOWANCE_MILLIS).toBe(500);
    // A host read that takes longer than the whole deadline is the store's time, not the script's.
    const host = fakeScriptHost({ state: [{ namespace: 'n', key: 'k', value: 1, version: 1 }] });
    const get = host.state.get;
    host.state.get = async (namespace, key) => {
      await new Promise((resolve) => setTimeout(resolve, 100 + WALL_CLOCK_ALLOWANCE_MILLIS));
      return get(namespace, key);
    };
    const session = await open({ cpuMillis: 100 });
    const before = workerCounts();
    const result = await session.run(
      await compileBundle(mapping(`    ctx.state.get('n', 'k');\n${ROOT}`)),
      scriptInput(),
      host,
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(workerCounts().started).toBe(before.started);
  });

  it('REQ-SCR-003 Q-235 AC2 unbounded recursion gives MAPPING_MEMORY from QuickJS at stackBytes and keeps the instance', async () => {
    const deeper = 'function deeper(n: number): number { return deeper(n + 1) + 1; }';
    const cases = [
      mapping('    return deeper(0);', deeper),
      // Getters, proxies, Reflect.apply, toString and the parser use more V8 stack per frame.
      mapping(`    const o: any = { get x(): number { return o.x + 1; } };\n    return o.x;`),
      mapping(`    const p: any = new Proxy({}, { get: (_t, k, r) => r[k] });\n    return p.x;`),
      mapping(
        '    return again(0);',
        'function again(n: number): number { return Reflect.apply(again, null, [n + 1]); }',
      ),
      mapping(
        `    const o = { toString(): string { return String(this); } };\n    return String(o);`,
      ),
      mapping(`    return (0, eval)('('.repeat(20000) + '1' + ')'.repeat(20000));`),
      // Through a host call, swallowed by the script.
      mapping(
        `    try { viaHost(ctx, 0); } catch { /* swallowed */ }\n${ROOT}`,
        `function viaHost(c: any, n: number): number { c.codes.lookup('u', 'k' + n); return viaHost(c, n + 1) + 1; }`,
      ),
      // While the host reads the thrown value: its message getter recurses.
      mapping(`    throw { get message() { return String(deeper(0)); } };`, deeper),
    ];
    // The host-call case makes about 1,500 sync hops; on a loaded machine their latency, which
    // counts as CPU, can pass the 5 s default and turn the breach into MAPPING_TIMEOUT.
    const session = await open({ cpuMillis: 120_000 });
    await expectOk(session);
    const before = workerCounts();
    for (const source of cases) {
      const result = await session.run(
        await compileBundle(source),
        scriptInput(),
        fakeScriptHost(),
      );
      expect(result.outcome, source).toMatchObject({ kind: 'error', code: 'MAPPING_MEMORY' });
      expect((result.outcome as { message: string }).message).toMatch(/stackBytes/);
      await expectOk(session);
    }
    // QuickJS's own check fired every time: the worker and its instance were kept.
    expect(workerCounts().started).toBe(before.started);
  });

  it('REQ-SCR-003 Q-235 AC2 the 1 MB stack is honoured exactly, not capped by the host thread', async () => {
    const depth = async (stackBytes: number) => {
      const session = await open({ stackBytes });
      const result = await session.run(
        await compileBundle(
          mapping(
            `    let max = 0;
    const deeper = (n: number): number => { max = n; return deeper(n + 1) + 1; };
    try { deeper(0); } catch { /* the overflow itself */ }
    const out = ctx.newDoc();
    out.add('depth', { max: String(max) });
    return out;`,
          ),
        ),
        scriptInput(),
        fakeScriptHost(),
      );
      expect(result.outcome).toEqual({ kind: 'ok' });
      const tree = result.outputs[0]?.tree as { c: { f: { max: string } }[] };
      return Number(tree.c[0]?.f.max);
    };
    const quarter = await depth(256 * 1024);
    const full = await depth(1024 * 1024);
    expect(full / quarter).toBeGreaterThan(3.5);
    expect(full / quarter).toBeLessThan(4.5);
    expect(workerStackMb(1024 * 1024)).toBe(WORKER_STACK_FACTOR);
    expect(workerStackMb(64 * 1024)).toBe(4);
  });

  it('REQ-SCR-003 Q-252 AC2 a session at the 4 MB cap runs a mapping ok and a recursion past it ends MAPPING_MEMORY', async () => {
    const session = await open({ stackBytes: MAX_STACK_BYTES, cpuMillis: 60_000 });
    await expectOk(session);
    const before = workerCounts();
    const result = await session.run(
      await compileBundle(
        mapping(
          '    return deeper(0);',
          'function deeper(n: number): number { return deeper(n + 1) + 1; }',
        ),
      ),
      scriptInput(),
      fakeScriptHost(),
    );
    expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_MEMORY' });
    expect((result.outcome as { message: string }).message).toMatch(/stackBytes/);
    await expectOk(session);
    // QuickJS's own check fired, not a worker failure: the worker was kept.
    expect(workerCounts().started).toBe(before.started);
  });

  it('REQ-SCR-003 Q-235 fallback: a V8 stack overflow in the worker is MAPPING_MEMORY and replaces the worker', async () => {
    // A worker stack far below WORKER_STACK_FACTOR lets V8's stack run out before QuickJS's check.
    const session = await createQuickJsRuntimeForTests({}, { workerStackMb: 4 }).open(
      DEFAULT_SCRIPT_LIMITS,
    );
    sessions.push(session);
    await expectOk(session);
    const before = workerCounts();
    const result = await session.run(
      await compileBundle(
        mapping(
          `    const o = { toString(): string { return String(this); } };\n    return String(o);`,
        ),
      ),
      scriptInput(),
      fakeScriptHost(),
    );
    expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_MEMORY' });
    expect((result.outcome as { message: string }).message).toMatch(/stackBytes/);
    await expectOk(session);
    await vi.waitFor(() =>
      expect(workerCounts()).toEqual({ started: before.started + 1, live: before.live }),
    );
  });

  it('REQ-SCR-004 AC4 a killed worker does not affect a concurrent session', async () => {
    const victim = await open({ cpuMillis: 200 });
    const bystander = await open({ cpuMillis: 5_000 });
    const bomb = await compileBundle(NATIVE_BOMB);
    const counting = await compileBundle(
      mapping(`    const out = ctx.newDoc();
    let sum = 0;
    for (let i = 0; i < 200_000; i++) sum += i % 7;
    out.add('n', { seq: ctx.counters.next('seq'), sum: String(sum) });
    return out;`),
    );
    const bystanderRuns = (async () => {
      const results = [];
      for (let i = 0; i < 10; i++) {
        results.push(await bystander.run(counting, scriptInput(), fakeScriptHost()));
      }
      return results;
    })();
    const [killed, results] = await Promise.all([
      victim.run(bomb, scriptInput(), fakeScriptHost()),
      bystanderRuns,
    ]);
    expect(killed.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_TIMEOUT' });
    for (const result of results) {
      expect(result.outcome).toEqual({ kind: 'ok' });
      expect(result.outputs[0]?.tree).toMatchObject({
        c: [{ f: { seq: '1', sum: '599994' } }],
      });
      expect(result.sideEffects.counters).toEqual([{ key: 'seq', callIndex: 0, value: 1n }]);
    }
  });

  it('REQ-SCR-004 AC5 a failing host read gives SpurError INTERNAL across the thread boundary, caught or not', async () => {
    const failure = new Error('store throttled');
    const host = fakeScriptHost();
    host.state.get = async () => {
      throw failure;
    };
    const session = await open();
    await expectOk(session);
    const before = workerCounts();
    for (const body of [
      `    ctx.state.get('ns', 'k');\n${ROOT}`,
      `    try { ctx.state.get('ns', 'k'); } catch { /* swallowed */ }\n    for (;;) {}`,
    ]) {
      const error = await session.run(await compileBundle(mapping(body)), scriptInput(), host).then(
        () => undefined,
        (e: unknown) => e as { name: string; code: string; cause: unknown },
      );
      expect(error, body).toMatchObject({ name: 'SpurError', code: 'INTERNAL' });
      // The host's own error object, not a copy that crossed the thread.
      expect(error?.cause).toBe(failure);
      await expectOk(session);
    }
    expect(workerCounts().started).toBe(before.started);
  });

  it('REQ-SCR-002 AC6 close() leaves no live worker after a run of sessions', async () => {
    const baseline = workerCounts().live;
    const opened: ScriptSession[] = [];
    for (let i = 0; i < 4; i++) {
      opened.push(await createQuickJsRuntime().open({ ...DEFAULT_SCRIPT_LIMITS, cpuMillis: 200 }));
    }
    expect(workerCounts().live).toBe(baseline + 4);
    const bundle = await compileBundle(ECHO);
    const bomb = await compileBundle(NATIVE_BOMB);
    await Promise.all(
      opened.map((s, i) => s.run(i === 0 ? bomb : bundle, scriptInput(), fakeScriptHost())),
    );
    await Promise.all(opened.map((s) => s.close()));
    expect(workerCounts().live).toBe(baseline);
    // A closed session does not start a worker again.
    await expect(opened[0]?.run(bundle, scriptInput(), fakeScriptHost())).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    expect(workerCounts().live).toBe(baseline);
  });
});
