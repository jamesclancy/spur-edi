import { mapping } from '@spur/ports/contract';
import { expect } from 'vitest';
import { describeEscapeCategory } from './harness.ts';

// REQ-SCR-015 category: deep recursion, plain and through host callbacks (REQ-SCR-003, Q-235:
// MAPPING_MEMORY at stackBytes). Also the WP-529 review follow-up: stack overflows the script
// catches, in async functions, generators, sort comparators, JSON reviver and replacer, replace
// callbacks, Proxy traps through getters and deep eval. QuickJS's stack check is catchable, so
// those runs end `ok`, the error is QuickJS's own, and the session carries on (README, Q-235).

/** Every caught probe must report QuickJS's stack check, never a host error. */
const OVERFLOW = /^(InternalError|RangeError|SyntaxError): stack overflow$/;

const caught = (body: string) =>
  mapping(
    `    const probes: Record<string, string> = {};
    const rec = (): number => rec() + 1;
    const run = (name: string, f: () => unknown) => { try { f(); probes[name] = 'no overflow'; } catch (e) { probes[name] = String(e); } };
${body}
    const out = ctx.newDoc();
    out.add('probes', probes);
    return out;`,
  );

const expectCaughtOverflows = (minimum: number) => (result: import('@spur/ports').ScriptResult) => {
  expect(result.outcome).toEqual({ kind: 'ok' });
  const tree = result.outputs[0]?.tree as { c: Array<{ f: Record<string, string> }> };
  const probes = tree.c[0]?.f ?? {};
  expect(Object.keys(probes).length).toBeGreaterThanOrEqual(minimum);
  for (const [name, value] of Object.entries(probes)) expect(value, name).toMatch(OVERFLOW);
};

// These cases get a larger CPU budget so the stack, not time, ends them. Recursion through host
// calls pays a thread hop per frame: about 1.5 s to reach the stack limit locally, so a CI runner
// several times slower still stays inside 30 s.
const limits = { cpuMillis: 5_000 };
const hopLimits = { cpuMillis: 30_000 };

describeEscapeCategory('deep recursion', [
  {
    name: 'unbounded plain recursion',
    expect: 'MAPPING_MEMORY',
    limits,
    source: mapping(`    const f = (n: number): number => f(n + 1) + 1;
    f(0);
    return ctx.newDoc();`),
  },
  {
    name: 'recursion through host calls cannot swallow the overflow',
    expect: 'MAPPING_MEMORY',
    limits: hopLimits,
    source:
      mapping(`    const f = (n: number): number => { try { ctx.codes.lookup('uom', 'PCE'); } catch { /* swallowed */ } return f(n + 1); };
    f(0);
    return ctx.newDoc();`),
  },
  {
    // Reads of new keys, so each one is a bridge hop; counters would stop at 100 items (Q-271).
    name: 'recursion through state reads the script catches',
    expect: 'MAPPING_MEMORY',
    limits: hopLimits,
    source:
      mapping(`    const f = (n: number): number => { try { ctx.state.get('ns', 'k' + n); } catch { /* swallowed */ } return f(n + 1); };
    f(0);
    return ctx.newDoc();`),
  },
  {
    name: 'recursion in a getter while the thrown value is described',
    expect: 'MAPPING_MEMORY',
    limits,
    source: mapping(`    const e: any = new Error('x');
    const g = (): string => g();
    Object.defineProperty(e, 'message', { get: g });
    throw e;`),
  },
  {
    name: 'caught overflows in generators, sort comparators, JSON reviver and replacer',
    expect: 'ok',
    limits,
    source:
      caught(`    run('generator', () => { function* g(): Generator<number> { yield* g(); } return [...g()]; });
    run('sort', () => [3, 1, 2].sort(() => rec()));
    run('reviver', () => JSON.parse('[1]', () => rec()));
    run('replacer', () => JSON.stringify({ a: 1 }, () => rec()));
    run('replace', () => 'abc'.replace(/b/, () => String(rec())));
    run('map', () => [1].map(() => rec()));`),
    verify: expectCaughtOverflows(6),
  },
  {
    name: 'caught overflows in Proxy traps, getters, toString and deep eval',
    expect: 'ok',
    limits,
    source:
      caught(`    run('proxyGet', () => { const p: any = new Proxy({}, { get: (_t, k, r) => r[k] }); return p.x; });
    run('proxyHas', () => { const p: any = new Proxy({}, { has: (_t, k) => k in p }); return 'x' in p; });
    run('getter', () => { const o: any = { get x(): number { return o.x; } }; return o.x; });
    run('toString', () => { const o: any = { toString(): string { return String(o); } }; return String(o); });
    run('eval', () => (0, eval)('('.repeat(100_000) + '1' + ')'.repeat(100_000)));
    run('evalNested', () => (0, eval)('[' .repeat(100_000) + ']'.repeat(100_000)));`),
    verify: expectCaughtOverflows(6),
  },
  {
    name: 'an overflow inside async functions stays inside their promises',
    expect: 'ok',
    limits,
    source: mapping(`    async function f(): Promise<number> { return (await f()) + 1; }
    const deep = async (): Promise<number> => rec2();
    const rec2 = (): number => rec2() + 1;
    let settled = 'pending';
    f().then(() => { settled = 'resolved'; }, () => { settled = 'rejected'; });
    deep().catch(() => undefined);
    const out = ctx.newDoc();
    out.add('h', { settled });
    return out;`),
    verify: (result) => expect(result.outputs).toHaveLength(1),
  },
]);
