import type { ScriptHost, ScriptLimits, ScriptSession } from '@spur/ports';
import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost, mapping, scriptInput } from '@spur/ports/contract';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createQuickJsRuntime } from '../../src/index.ts';
import { BRIDGE_FUNCTIONS, MAX_BRIDGE_ARGS } from '../../src/sandbox/protocol.ts';
import { contextEnv } from '../context/helpers.ts';
import { compileBundle } from '../sandbox-helpers.ts';

// WP-529 review round 2: whatever a script passes through the bridge is the script's problem
// (MAPPING_ERROR, or caught by the script), never a protocol break of the worker (INTERNAL).

const LIMITS: ScriptLimits = { ...DEFAULT_SCRIPT_LIMITS, maxStateWrites: 1_000_000 };

/** A value a script can build, described in JSON so the plan can ride in the input document. */
type Value =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'long'; n: number }
  | { k: 'longmb'; n: number }
  | {
      k:
        | 'nan'
        | 'inf'
        | '-inf'
        | '-0'
        | 'lone'
        | 'true'
        | 'null'
        | 'undef'
        | 'bigint'
        | 'symbol'
        | 'obj'
        | 'getter'
        | 'proxy'
        | 'sparse'
        | 'fn'
        | 'date'
        | 'boxed';
    };
interface Call {
  fn: string;
  args: Value[];
}

/** Builds each described value inside the sandbox and calls `__spurHost` with it. */
const PROBE = mapping(
  `    const plan = JSON.parse(inn.require('BGM', '1004')) as { caught: any[]; last?: any };
    const host = (globalThis as any).__spurHost;
    const call = (c: any) => host[c.fn](...c.args.map(make));
    for (const c of plan.caught) {
      try { call(c); } catch { /* the script's own error */ }
    }
    if (plan.last) call(plan.last);
    return ctx.newDoc();`,
  `function make(d: any): unknown {
  switch (d.k) {
    case 'num': return d.v;
    case 'str': return d.v;
    case 'long': return 'x'.repeat(d.n);
    case 'longmb': return '€'.repeat(d.n);
    case 'nan': return NaN;
    case 'inf': return Infinity;
    case '-inf': return -Infinity;
    case '-0': return -0;
    case 'lone': return '\\uD800';
    case 'true': return true;
    case 'null': return null;
    case 'undef': return undefined;
    case 'bigint': return BigInt(7);
    case 'symbol': return Symbol('s');
    case 'obj': return { a: 1 };
    case 'getter': return { get a(): never { throw new Error('getter'); }, toString(): never { throw new Error('toString'); } };
    case 'proxy': return new Proxy({}, { get() { throw new Error('trap'); }, getPrototypeOf() { throw new Error('trap'); } });
    case 'sparse': return [, 1];
    case 'fn': return () => 1;
    case 'date': return new Date(0);
    case 'boxed': return new Number(1);
  }
  throw new Error('unknown value kind');
}`,
);

const value: fc.Arbitrary<Value> = fc.oneof(
  fc.double().map((v) => ({ k: 'num', v }) as Value),
  fc.string({ unit: 'binary', maxLength: 40 }).map((v) => ({ k: 'str', v }) as Value),
  fc
    .constantFrom(
      'units',
      'ns',
      'k',
      'info',
      'warn',
      '{"a":1}',
      'null',
      'daily',
      'yearly',
      'never',
      'a#b',
      '#',
      'inv@20261222',
      '@',
    )
    .map((v) => ({ k: 'str', v }) as Value),
  fc.integer({ min: 0, max: 100_000 }).map((n) => ({ k: 'long', n }) as Value),
  // Around the 512-byte name bound: 170 three-byte characters fit, 171 do not.
  fc.integer({ min: 160, max: 400 }).map((n) => ({ k: 'longmb', n }) as Value),
  fc
    .constantFrom(
      'nan',
      'inf',
      '-inf',
      '-0',
      'lone',
      'true',
      'null',
      'undef',
      'bigint',
      'symbol',
      'obj',
      'getter',
      'proxy',
      'sparse',
      'fn',
      'date',
      'boxed',
    )
    .map((k) => ({ k }) as Value),
);

const call: fc.Arbitrary<Call> = fc.record({
  fn: fc.constantFrom(...BRIDGE_FUNCTIONS),
  args: fc.array(value, { maxLength: MAX_BRIDGE_ARGS + 4 }),
});

const plan = fc.record({
  caught: fc.array(call, { maxLength: 12 }),
  last: fc.option(call, { nil: undefined }),
});

const inputWith = (planJson: string) =>
  scriptInput({
    document: {
      editype: 'edifact',
      messageType: 'ORDERS_D96A',
      tree: { rec: 'ROOT', f: {}, c: [{ rec: 'BGM', f: { '1004': planJson } }] },
    },
  });

const runs = (() => {
  const n = Number.parseInt(process.env.SPUR_PROPERTY_RUNS ?? '', 10);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 2_000) : 100;
})();

describe('WP-529 script values through the bridge', () => {
  let session: ScriptSession;
  let probe: Awaited<ReturnType<typeof compileBundle>>;
  beforeAll(async () => {
    session = await createQuickJsRuntime().open(LIMITS);
    probe = await compileBundle(PROBE);
  });
  afterAll(async () => {
    await session.close();
  });

  // WP-204: the real host over the memory tracking store, whose keys refuse `#` and whose
  // allocations and state reads run for real, so a name the store refuses would show as INTERNAL.
  const realHost = () => contextEnv().host();
  const runPlan = (p: { caught: Call[]; last?: Call }, host: ScriptHost = fakeScriptHost()) =>
    session.run(probe, inputWith(JSON.stringify(p)), host);

  for (const [name, args] of [
    ['NaN', [{ k: 'nan' }, { k: 'str', v: 'k' }]],
    ['Infinity', [{ k: 'inf' }, { k: 'str', v: 'k' }]],
    ['-Infinity', [{ k: '-inf' }, { k: 'str', v: 'k' }]],
  ] as const) {
    it(`REQ-SCR-004 codes.lookup with ${name} gives MAPPING_ERROR, caught or not, never INTERNAL`, async () => {
      const last: Call = { fn: 'lookup', args: [...args] };
      const uncaught = await runPlan({ caught: [], last });
      expect(uncaught.outcome).toMatchObject({
        kind: 'error',
        code: 'MAPPING_ERROR',
        message: 'TypeError: Invalid arguments to codes.lookup',
      });
      expect((await runPlan({ caught: [last] })).outcome).toEqual({ kind: 'ok' });
    });
  }

  it('REQ-SCR-004 the SDK forwards NaN and Infinity as MAPPING_ERROR', async () => {
    for (const bad of ['NaN', 'Infinity']) {
      const result = await session.run(
        await compileBundle(
          mapping(`    ctx.codes.lookup(${bad} as any, 'k');\n    return ctx.newDoc();`),
        ),
        scriptInput(),
        fakeScriptHost(),
      );
      expect(result.outcome, bad).toMatchObject({ kind: 'error', code: 'MAPPING_ERROR' });
    }
  });

  it(`REQ-SCR-004 a bridge call with ${MAX_BRIDGE_ARGS + 1} arguments gives MAPPING_ERROR, caught or not`, async () => {
    const args: Value[] = [
      { k: 'str', v: 'info' },
      ...Array(MAX_BRIDGE_ARGS).fill({ k: 'num', v: 1 }),
    ];
    const last: Call = { fn: 'log', args };
    const uncaught = await runPlan({ caught: [], last });
    expect(uncaught.outcome).toMatchObject({
      kind: 'error',
      code: 'MAPPING_ERROR',
      message: 'TypeError: Too many arguments to __spurHost.log',
    });
    expect((await runPlan({ caught: [last] })).outcome).toEqual({ kind: 'ok' });
    // Exactly the cap still reaches the host, which refuses the shape as usual.
    const atCap = await runPlan({ caught: [], last: { fn: 'log', args: args.slice(1) } });
    expect(atCap.outcome).toMatchObject({
      code: 'MAPPING_ERROR',
      message: /Invalid arguments to log/,
    });
  });

  it(
    'REQ-SCR-004 property: random script values through every bridge function never give INTERNAL',
    async () => {
      await fc.assert(
        fc.asyncProperty(plan, async (p) => {
          // A rejection here would be SpurError INTERNAL (or CONFIG_INVALID); outcomes are fine.
          const result = await runPlan(p, realHost());
          if (result.outcome.kind === 'error') {
            expect(['MAPPING_ERROR', 'MAPPING_LIMIT']).toContain(result.outcome.code);
          } else {
            expect(result.outcome).toEqual({ kind: 'ok' });
          }
        }),
        { numRuns: runs },
      );
    },
    Math.max(120_000, runs * 500),
  );
});
