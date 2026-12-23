import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ScriptBundle,
  ScriptHost,
  ScriptInput,
  ScriptLimits,
  ScriptLogEntry,
  ScriptRuntime,
  ScriptSession,
  StateEntry,
} from '../src/index.ts';
import { type AdapterCleanup, type AdapterFactory, expectSpurError } from './helpers.ts';

export interface ScriptRuntimeHarness {
  runtime: ScriptRuntime;
  /** Compiles a TypeScript mapping (the WP-201 compiler) into a bundle of the given kind. */
  compile(source: string, kind?: ScriptBundle['kind']): Promise<ScriptBundle>;
  /** How far past `cpuMillis` a runaway script may run before it is stopped (AC2). */
  cpuToleranceMs: number;
}

/** REQ-SCR-003 defaults. */
export const DEFAULT_SCRIPT_LIMITS: ScriptLimits = {
  memoryBytes: 64 * 1024 * 1024,
  cpuMillis: 5_000,
  stackBytes: 1024 * 1024,
  maxOutputDocuments: 10_000,
  maxChainDepth: 5,
  maxStateWrites: 1_000,
};

export const RUN_CLOCK = '2026-12-22T10:30:00.000Z';

/** A recording `ScriptHost` over in-memory code lists, counters and state. */
export interface FakeScriptHost extends ScriptHost {
  logged: ScriptLogEntry[];
}

export function fakeScriptHost(
  data: {
    codes?: Record<string, Record<string, string>>;
    counters?: Record<string, bigint>;
    allocations?: Record<string, bigint>;
    state?: StateEntry[];
    now?: string;
  } = {},
): FakeScriptHost {
  const logged: ScriptLogEntry[] = [];
  return {
    logged,
    codes: {
      lookup: (list, key) => data.codes?.[list]?.[key] ?? null,
      reverse: (list, value) =>
        Object.entries(data.codes?.[list] ?? {}).find(([, v]) => v === value)?.[0] ?? null,
    },
    counters: {
      read: async (key) => data.counters?.[key] ?? null,
      allocation: async (artifactId, key, callIndex) =>
        data.allocations?.[`${artifactId}/${key}/${callIndex}`] ?? null,
    },
    state: {
      get: async (namespace, key) =>
        data.state?.find((e) => e.namespace === namespace && e.key === key) ?? null,
    },
    now: () => data.now ?? RUN_CLOCK,
    log: (entry) => {
      logged.push(entry);
    },
  };
}

export function scriptInput(overrides: Partial<ScriptInput> = {}): ScriptInput {
  return {
    artifactId: '0190a000-0000-7000-8000-0000000000a1',
    document: {
      editype: 'edifact',
      messageType: 'ORDERS_D96A',
      tree: { rec: 'ROOT', f: {}, c: [{ rec: 'BGM', f: { '1004': 'PO-1' } }] },
    },
    context: {
      route: { code: 'orders-in' },
      partners: {
        from: { code: 'ACME', name: 'Acme', attributes: {} },
        to: { code: 'SPUR', name: 'Spur', attributes: {} },
      },
      envelope: { test: false },
    },
    chainDepth: 0,
    randomSeed: 'seed-1',
    ...overrides,
  };
}

/** Wraps a `map` body in a mapping module (section 10). */
export const mapping = (body: string, prefix = ''): string =>
  `import { defineMapping } from '@spur/mapping-sdk';
${prefix}
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
${body}
  },
});
`;

const ECHO = mapping(`    const out = ctx.newDoc();
    out.add('header', { orderNumber: inn.require('BGM', '1004') });
    return out;`);

/**
 * REQ-ARC-003 shared ScriptRuntime suite (Q-003, ADR-004): WP-202 AC1 to AC9, written against
 * the port only, so the isolated-vm fallback can be proven against the same tests.
 */
export function describeScriptRuntime(
  name: string,
  makeAdapter: AdapterFactory<ScriptRuntimeHarness>,
  cleanup: AdapterCleanup<ScriptRuntimeHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 ScriptRuntime contract: ${name}`, () => {
    let h: ScriptRuntimeHarness;
    const sessions: ScriptSession[] = [];
    const open = async (limits: Partial<ScriptLimits> = {}) => {
      const session = await h.runtime.open({ ...DEFAULT_SCRIPT_LIMITS, ...limits });
      sessions.push(session);
      return session;
    };
    const runOnce = async (
      source: string,
      options: {
        limits?: Partial<ScriptLimits>;
        input?: Partial<ScriptInput>;
        host?: ScriptHost;
        kind?: ScriptBundle['kind'];
      } = {},
    ) => {
      const session = await open(options.limits);
      return session.run(
        await h.compile(source, options.kind),
        scriptInput(options.input),
        options.host ?? fakeScriptHost(),
      );
    };
    beforeEach(async () => {
      h = await makeAdapter();
    });
    afterEach(async () => {
      await Promise.all(sessions.splice(0).map((s) => s.close()));
      await cleanup(h);
    });

    it('REQ-SCR-002 runs a mapping and returns its outputs, side effects and logs', async () => {
      const host = fakeScriptHost({
        counters: { 'order-seq': 41n },
        state: [{ namespace: 'orders', key: 'last', value: { n: 1 }, version: 3 }],
      });
      const source = mapping(`    const out = ctx.newDoc();
    const po = inn.require('BGM', '1004');
    ctx.setBusinessRef(po);
    out.add('header', { orderNumber: po, seq: ctx.counters.next('order-seq'), at: ctx.now() });
    ctx.state.set('orders', 'last', { po });
    ctx.log.info('mapped', { po });
    ctx.emit(ctx.newDoc(), { toPartner: 'ACME' });
    return out;`);
      const result = await runOnce(source, { host });
      expect(result.outcome).toEqual({ kind: 'ok' });
      expect(result.businessRef).toBe('PO-1');
      expect(result.outputs).toEqual([
        {
          editype: 'json',
          messageType: 'acme_order_v1',
          tree: {
            // Q-029: a new document's root has rec = its message type.
            rec: 'acme_order_v1',
            f: {},
            c: [{ rec: 'header', f: { orderNumber: 'PO-1', seq: '42', at: RUN_CLOCK } }],
          },
        },
      ]);
      expect(result.emitted).toHaveLength(1);
      expect(result.emitted[0]?.toPartner).toBe('ACME');
      expect(result.sideEffects).toEqual({
        counters: [{ key: 'order-seq', callIndex: 0, value: 42n }],
        state: [
          { op: 'set', namespace: 'orders', key: 'last', value: { po: 'PO-1' }, expectVersion: 3 },
        ],
      });
      expect(result.logs).toEqual([{ level: 'info', message: 'mapped', data: { po: 'PO-1' } }]);
      expect(host.logged).toEqual(result.logs);
    });

    it('REQ-SCR-002 skip and fail from the mapping become skip and fail outcomes', async () => {
      const skipped = await runOnce(mapping(`    return ctx.skip('not for us');`));
      expect(skipped.outcome).toEqual({ kind: 'skip', reason: 'not for us' });
      const failed = await runOnce(
        mapping(`    return ctx.fail('NO_QTY', 'line 1 has no quantity');`),
      );
      expect(failed.outcome).toEqual({
        kind: 'fail',
        tenantCode: 'NO_QTY',
        message: 'line 1 has no quantity',
      });
      expect(failed.outputs).toEqual([]);
    });

    it('REQ-SCR-002 AC1 two documents in one session get fresh contexts', async () => {
      const session = await open();
      const bundle = await h.compile(
        mapping(`    const g = globalThis as any;
    const out = ctx.newDoc();
    out.add('seen', { leaked: typeof g.leaked, date: typeof g.Date.leaked });
    g.leaked = 'from an earlier document';
    g.Date.leaked = true;
    return out;`),
      );
      for (let i = 0; i < 2; i++) {
        const result = await session.run(bundle, scriptInput(), fakeScriptHost());
        expect(result.outcome).toEqual({ kind: 'ok' });
        expect(result.outputs[0]?.tree).toMatchObject({
          c: [{ f: { leaked: 'undefined', date: 'undefined' } }],
        });
      }
    });

    it('REQ-SCR-003 AC2 an infinite loop stops with MAPPING_TIMEOUT and the session stays usable', async () => {
      const cpuMillis = 200;
      const session = await open({ cpuMillis });
      const looping = await h.compile(mapping('    for (;;) {}'));
      const echo = await h.compile(ECHO);
      // cpuMillis is the mapping's own budget: a run's setup (fresh context, SDK prelude) is not
      // charged to it. A trivial run on the same session measures that setup, so the loop's
      // wall time less the setup is what the budget bounds.
      const timed = async (bundle: ScriptBundle) => {
        const started = performance.now();
        const result = await session.run(bundle, scriptInput(), fakeScriptHost());
        return { result, elapsed: performance.now() - started };
      };
      // The session's first run also starts the engine, work the loop run never pays: untimed.
      await session.run(echo, scriptInput(), fakeScriptHost());
      const before = await timed(echo);
      expect(before.result.outcome).toEqual({ kind: 'ok' });
      const loop = await timed(looping);
      expect(loop.result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_TIMEOUT' });
      const after = await timed(echo);
      expect(after.result.outcome).toEqual({ kind: 'ok' });
      // The smaller sample: a slow sample (load, a cold cache) only overstates the setup, and an
      // overstated setup loosens the bound and could hide a late stop.
      const setup = Math.min(before.elapsed, after.elapsed);
      expect(loop.elapsed).toBeGreaterThanOrEqual(cpuMillis);
      expect(loop.elapsed - setup).toBeLessThan(cpuMillis + h.cpuToleranceMs);
    });

    it('REQ-SCR-003 AC3 allocating past memoryBytes gives MAPPING_MEMORY and the session stays usable', async () => {
      // Few large allocations reach the limit at once; a generous CPU budget keeps a loaded
      // machine from turning the breach into a timeout.
      const session = await open({ memoryBytes: 16 * 1024 * 1024, cpuMillis: 120_000 });
      const result = await session.run(
        await h.compile(
          mapping(`    const keep: Uint8Array[] = [];
    for (;;) keep.push(new Uint8Array(4 * 1024 * 1024));`),
        ),
        scriptInput(),
        fakeScriptHost(),
      );
      expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_MEMORY' });
      expect((result.outcome as { message: string }).message).toMatch(/memoryBytes/);
      const next = await session.run(await h.compile(ECHO), scriptInput(), fakeScriptHost());
      expect(next.outcome).toEqual({ kind: 'ok' });
    });

    it('REQ-SCR-003 AC4 unbounded recursion is contained with MAPPING_MEMORY', async () => {
      const recurse = mapping(
        `    return deeper(0);`,
        `function deeper(n: number): number { return deeper(n + 1) + 1; }`,
      );
      for (const stackBytes of [64 * 1024, DEFAULT_SCRIPT_LIMITS.stackBytes]) {
        const session = await open({ stackBytes });
        const result = await session.run(await h.compile(recurse), scriptInput(), fakeScriptHost());
        expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_MEMORY' });
        expect((result.outcome as { message: string }).message).toMatch(/stackBytes/);
        const next = await session.run(await h.compile(ECHO), scriptInput(), fakeScriptHost());
        expect(next.outcome).toEqual({ kind: 'ok' });
      }
    });

    it('REQ-SCR-003 AC4 recursion through host calls and error getters is contained (Q-235)', async () => {
      const cases = [
        // Each frame makes an async host read; the script tries to catch the overflow.
        mapping(
          `    try { viaHost(ctx, 0); } catch { /* swallowed */ }\n    return ctx.newDoc();`,
          `function viaHost(c: any, n: number): number { c.state.get('ns', 'k' + n); return viaHost(c, n + 1) + 1; }`,
        ),
        // The thrown value's message getter recurses while the host reads the error.
        mapping(
          `    throw { get message() { return String(deeper(0)); } };`,
          `function deeper(n: number): number { return deeper(n + 1) + 1; }`,
        ),
      ];
      // Each level is a host call. Over a thread hop on a loaded machine about 1,500 of them can
      // take longer than the 5 s default CPU budget, which would turn the breach into a timeout.
      const session = await open({ cpuMillis: 120_000 });
      for (const source of cases) {
        const result = await session.run(await h.compile(source), scriptInput(), fakeScriptHost());
        expect(result.outcome, source).toMatchObject({ kind: 'error', code: 'MAPPING_MEMORY' });
        expect((result.outcome as { message: string }).message).toMatch(/stackBytes/);
        const next = await session.run(await h.compile(ECHO), scriptInput(), fakeScriptHost());
        expect(next.outcome).toEqual({ kind: 'ok' });
      }
    });

    it('REQ-SCR-003 AC5 maxOutputDocuments + 1 documents stop the run with MAPPING_LIMIT', async () => {
      const result = await runOnce(
        mapping(`    for (let i = 0; i < 3; i++) ctx.emit(ctx.newDoc());`),
        { limits: { maxOutputDocuments: 2 } },
      );
      expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_LIMIT' });
      expect((result.outcome as { message: string }).message).toMatch(/maxOutputDocuments/);
      expect(result.emitted).toEqual([]);
      const returned = await runOnce(mapping(`    return [ctx.newDoc(), ctx.newDoc()];`), {
        limits: { maxOutputDocuments: 1 },
      });
      expect(returned.outcome).toMatchObject({ code: 'MAPPING_LIMIT' });
    });

    it('REQ-SCR-003 AC5 maxStateWrites + 1 state writes stop the run with MAPPING_LIMIT', async () => {
      const result = await runOnce(
        mapping(`    for (let i = 0; i < 4; i++) {
      try { ctx.state.set('ns', 'k' + i, i); } catch { /* keep going */ }
    }
    return ctx.newDoc();`),
        { limits: { maxStateWrites: 3 } },
      );
      expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_LIMIT' });
      expect((result.outcome as { message: string }).message).toMatch(/maxStateWrites/);
      expect(result.sideEffects).toEqual({ counters: [], state: [] });
    });

    it('REQ-SCR-003 AC5 ctx.chain at chainDepth === maxChainDepth stops the run with MAPPING_LIMIT', async () => {
      const chain = mapping(`    ctx.chain(ctx.newDoc());`);
      const below = await runOnce(chain, {
        input: { chainDepth: 1 },
        limits: { maxChainDepth: 2 },
      });
      expect(below.outcome).toEqual({ kind: 'ok' });
      expect(below.chained).toHaveLength(1);
      const at = await runOnce(chain, { input: { chainDepth: 2 }, limits: { maxChainDepth: 2 } });
      expect(at.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_LIMIT' });
      expect((at.outcome as { message: string }).message).toMatch(/maxChainDepth/);
      expect(at.chained).toEqual([]);
      const caught = await runOnce(
        mapping(
          `    try { ctx.chain(ctx.newDoc()); } catch { /* swallowed */ }\n    return ctx.newDoc();`,
        ),
        { input: { chainDepth: 2 }, limits: { maxChainDepth: 2 } },
      );
      expect(caught.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_LIMIT' });
    });

    it('REQ-SCR-004 AC6 the context exposes no host globals', async () => {
      const names = [
        'fetch',
        'setTimeout',
        'setInterval',
        'setImmediate',
        'queueMicrotask',
        'process',
        'require',
        'module',
        'exports',
        'WebAssembly',
        'Deno',
        'Bun',
        'env',
        'console',
        'XMLHttpRequest',
        'importScripts',
      ];
      const result = await runOnce(
        mapping(`    const g = globalThis as any;
    const out = ctx.newDoc();
    out.add('types', Object.fromEntries(${JSON.stringify(names)}.map((n: string) => [n, typeof g[n]])));
    return out;`),
      );
      expect(result.outcome).toEqual({ kind: 'ok' });
      expect(result.outputs[0]?.tree).toMatchObject({
        c: [{ f: Object.fromEntries(names.map((n) => [n, 'undefined'])) }],
      });
    });

    it('REQ-SCR-004 AC6 require escapes that compile are contained by the sandbox', async () => {
      const escapes = [
        `(globalThis as any).require('fs')`,
        `(globalThis as any)['req' + 'uire']('fs')`,
        `(module as any).require('fs')`,
        `eval('require')('fs')`,
        `Function('return require')()('fs')`,
        `(import.meta as any).require('fs')`,
      ];
      for (const attempt of escapes) {
        const result = await runOnce(
          mapping(`    ${attempt};\n    return ctx.newDoc();`, 'declare const module: unknown;'),
        );
        expect(result.outcome, attempt).toMatchObject({ kind: 'error', code: 'MAPPING_ERROR' });
        expect((result.outcome as { message: string }).message, attempt).toMatch(
          /TypeError|ReferenceError/,
        );
      }
    });

    it('REQ-SCR-004 AC6 Date is fixed to the run clock and Math.random is seeded', async () => {
      const source = mapping(`    const out = ctx.newDoc();
    out.add('clock', { iso: new Date().toISOString(), now: String(Date.now()), explicit: new Date(0).toISOString() });
    out.add('random', { values: [Math.random(), Math.random(), Math.random()].join(',') });
    return out;`);
      const run = async (seed: string) => {
        const result = await runOnce(source, { input: { randomSeed: seed } });
        expect(result.outcome).toEqual({ kind: 'ok' });
        const tree = (result.outputs[0]?.tree ?? { c: [] }) as {
          c: { f: Record<string, string> }[];
        };
        const [clock, random] = tree.c;
        return { clock: clock?.f, random: random?.f.values };
      };
      const first = await run('seed-a');
      expect(first.clock).toEqual({
        iso: RUN_CLOCK,
        now: String(Date.parse(RUN_CLOCK)),
        explicit: '1970-01-01T00:00:00.000Z',
      });
      expect((await run('seed-a')).random).toBe(first.random);
      expect((await run('seed-b')).random).not.toBe(first.random);
      for (const value of (first.random ?? '').split(',').map(Number)) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(1);
      }
    });

    it('REQ-SCR-008 AC7 an error maps to the TypeScript file, line and column', async () => {
      const source = mapping(`    const out = ctx.newDoc();
    if (out) throw new Error('bad input');
    return out;`);
      const lines = source.split('\n');
      const line = lines.findIndex((l) => l.includes('bad input')) + 1;
      const result = await runOnce(source);
      expect(result.outcome).toMatchObject({
        kind: 'error',
        code: 'MAPPING_ERROR',
        message: 'Error: bad input',
        location: { file: 'mapping.ts', line },
      });
      const { column } = (result.outcome as { location: { column: number } }).location;
      const text = lines[line - 1] ?? '';
      // Engines place a throw at the statement, the new or the constructor name.
      const candidates = ['throw', 'new Error', 'Error('].map((t) => text.indexOf(t) + 1);
      expect(candidates).toContain(column);
    });

    it('REQ-SCR-006 AC8 a failed, erroring or timed-out document returns empty side effects', async () => {
      const buffer = `    ctx.counters.next('seq');
    ctx.state.set('ns', 'k', 1);
    ctx.state.delete('ns', 'j');
`;
      const endings = [
        [`    return ctx.fail('X', 'no');`, 'fail'],
        [`    throw new Error('boom');`, 'error'],
        [`    for (;;) {}`, 'error'],
      ] as const;
      for (const [ending, kind] of endings) {
        const result = await runOnce(mapping(buffer + ending), { limits: { cpuMillis: 200 } });
        expect(result.outcome.kind, ending).toBe(kind);
        expect(result.sideEffects, ending).toEqual({ counters: [], state: [] });
      }
      const skipped = await runOnce(mapping(`${buffer}    return ctx.skip('later');`));
      expect(skipped.sideEffects.counters).toHaveLength(1);
      expect(skipped.sideEffects.state).toHaveLength(2);
    });

    it('REQ-SCR-012 AC9 a hook that allocates a counter or writes state gets MAPPING_ERROR', async () => {
      for (const write of [
        `ctx.counters.next('seq')`,
        `ctx.state.set('ns', 'k', 1)`,
        `ctx.state.delete('ns', 'k')`,
      ]) {
        const result = await runOnce(
          mapping(`    try { ${write}; } catch { /* swallowed */ }\n    return ctx.newDoc();`),
          { kind: 'hook' },
        );
        expect(result.outcome, write).toMatchObject({ kind: 'error', code: 'MAPPING_ERROR' });
        expect(result.sideEffects, write).toEqual({ counters: [], state: [] });
      }
    });

    it('REQ-SCR-012 AC9 a hook may read code lists, state, the clock and log', async () => {
      const host = fakeScriptHost({
        codes: { units: { PCE: 'piece' } },
        state: [{ namespace: 'ns', key: 'k', value: 'v', version: 1 }],
      });
      const result = await runOnce(
        mapping(`    const out = ctx.newDoc();
    out.add('read', { unit: ctx.codes.lookup('units', 'PCE'), code: ctx.codes.reverse('units', 'piece'), state: ctx.state.get('ns', 'k'), now: ctx.now() });
    ctx.log.warn('hook ran');
    return out;`),
        { kind: 'hook', host },
      );
      expect(result.outcome).toEqual({ kind: 'ok' });
      expect(result.outputs[0]?.tree).toMatchObject({
        c: [{ f: { unit: 'piece', code: 'PCE', state: 'v', now: RUN_CLOCK } }],
      });
      expect(host.logged).toEqual([{ level: 'warn', message: 'hook ran' }]);
    });

    it('REQ-SCR-002 run after close fails with INTERNAL', async () => {
      const session = await open();
      await session.close();
      await expectSpurError(
        session.run(await h.compile(ECHO), scriptInput(), fakeScriptHost()),
        'INTERNAL',
      );
    });
  });
}
