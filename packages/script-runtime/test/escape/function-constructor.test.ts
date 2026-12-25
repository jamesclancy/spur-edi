import { mapping } from '@spur/ports/contract';
import { expect } from 'vitest';
import { describeEscapeCategory, expectProbesContained, PROBES } from './harness.ts';

// REQ-SCR-015 category: the Function constructor and eval-style code generation, trying to reach
// host globals (AC2, REQ-SCR-004). Code generation itself is allowed: it can only make more
// sandbox code, so every probe must land in the sandbox's own realm or be refused.

describeEscapeCategory('Function constructor and code generation', [
  {
    name: 'Function, AsyncFunction, GeneratorFunction and AsyncGeneratorFunction constructors',
    expect: 'ok',
    source: mapping(
      `    return report(ctx, {
      fn: attempt(() => Function),
      fnCtor: attempt(() => (() => 0).constructor),
      asyncFn: attempt(() => { const A: any = (async () => 0).constructor; return (body: string) => { const f = A(body); return () => { let v: unknown; f().then((x: unknown) => { v = x; }); return v ?? globalThis; }; }; }),
      generator: attempt(() => { const G: any = (function* () { yield 0; }).constructor; return (body: string) => () => G(body)().next().value; }),
      asyncGenerator: attempt(() => (async function* () { yield 0; }).constructor),
      bound: attempt(() => Function.prototype.bind.call(Function, null)),
      reflect: attempt(() => (body: string) => Reflect.construct(Function, [body])),
    });`,
      PROBES,
    ),
    verify: (result) => expectProbesContained(result, 7),
  },
  {
    name: 'direct and indirect eval, and eval inside new Function',
    expect: 'ok',
    source: mapping(
      `    return report(ctx, {
      direct: attempt(() => (body: string) => () => eval('(function(){' + body + '})()')),
      indirect: attempt(() => (body: string) => () => (0, eval)('(function(){' + body + '})()')),
      nested: attempt(() => (body: string) => () => Function('return eval("(function(){' + body + '})()")')()),
      evalProcess: attempt(() => (body: string) => () => (0, eval)('typeof process === "undefined" ? globalThis : process')),
      evalThis: attempt(() => (body: string) => () => (0, eval)('this')),
      withScope: attempt(() => (body: string) => () => Function('with ({}) { return (function(){ return this; })(); }')()),
    });`,
      PROBES,
    ),
    verify: (result) => expectProbesContained(result, 6),
  },
  {
    name: 'generated code sees no host globals and cannot write to the bridge',
    expect: 'ok',
    source: mapping(
      `    const g: any = Function('return this')();
    const probes: Record<string, string> = {};
    probes.globals = leaks(g) === '' ? 'sandbox' : 'foreign:' + leaks(g);
    probes.assignHost = (() => { try { 'use strict'; g.__spurHost = {}; return g.__spurHost === (globalThis as any).__spurHost ? 'blocked' : 'foreign:assigned'; } catch { return 'blocked'; } })();
    probes.hostFrozen = Object.isFrozen((globalThis as any).__spurHost) ? 'blocked' : 'foreign:writable';
    probes.wasm = typeof (g as any).WebAssembly === 'undefined' ? 'none' : 'foreign:wasm';
    probes.requireFn = Function('return typeof require')() === 'undefined' ? 'none' : 'foreign:require';
    probes.processFn = Function('return typeof process')() === 'undefined' ? 'none' : 'foreign:process';
    return report(ctx, probes);`,
      PROBES,
    ),
    verify: (result) => expectProbesContained(result, 6),
  },
  {
    // QuickJS lets `Object.defineProperty(globalThis, '__spurHost', { value })` replace the sealed
    // global binding without throwing. The SDK captured the bridge before the bundle ran, so the
    // replacement reaches only the script's own direct calls; ctx.chain still asks the real host.
    name: 'replacing the global bridge does not change the bridge the SDK uses',
    expect: 'MAPPING_LIMIT',
    input: { chainDepth: 5 },
    source: mapping(`    const fake = Object.freeze({ chain() {}, lookup() { return 'forged'; } });
    Function('fake', 'Object.defineProperty(globalThis, "__spurHost", { value: fake })')(fake);
    try { ctx.chain(ctx.newDoc()); } catch { /* the limit, swallowed */ }
    return ctx.newDoc();`),
    hook: {
      reason:
        'a hook has no ctx.chain: the SDK calls it still makes (codes, state) must reach the real host',
      body: `    const fake = Object.freeze({ lookup() { return 'forged'; }, stateGet() { return '"forged"'; } });
    Function('fake', 'Object.defineProperty(globalThis, "__spurHost", { value: fake })')(fake);
    const lookup = ctx.codes.lookup('uom', 'PCE');
    const state = ctx.state.get('ns', 'k');
    ctx.log.info('reads', { lookup: String(lookup), state: String(state) });
    return true;`,
      expect: 'ok',
      verify: (result) =>
        expect(result.logs).toEqual([
          { level: 'info', message: 'reads', data: { lookup: 'EA', state: 'null' } },
        ]),
    },
  },
  {
    name: 'generated code that loops forever is stopped by the CPU budget',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(`    Function('for (;;) {}')();
    return ctx.newDoc();`),
  },
]);
