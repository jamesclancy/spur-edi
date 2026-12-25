import { mapping } from '@spur/ports/contract';
import { expect } from 'vitest';
import { describeEscapeCategory, expectProbesContained, PROBES } from './harness.ts';

// REQ-SCR-015 category: prototype tricks on bridged values. `__proto__` and `constructor` walks
// from ctx, docs, nodes, Decimals, host return values and error objects try to reach a host realm
// or host function (AC2, REQ-SCR-004). Also: prototype pollution through returned values, catching
// skip and fail, and the six require escapes (WP-202 review follow-ups).

/** Walks from host return values; `seq` is the counter value (a clock value for a hook). */
const walks = (seq: string) =>
  mapping(
    `    const looked = ctx.codes.lookup('uom', 'PCE') as any;
    const got = ctx.state.get('ns', 'k') as any;
    const seq = ${seq} as any;
    let sdkError: any; try { inn.require('NOPE', 'x'); } catch (e) { sdkError = e; }
    let bridgeError: any; try { (globalThis as any).__spurHost.lookup({}); } catch (e) { bridgeError = e; }
    let limitError: any; try { ctx.codes.require('missing', 'x'); } catch (e) { limitError = e; }
    return report(ctx, {
      lookup: attempt(() => looked.constructor.constructor),
      lookupProto: attempt(() => looked.__proto__.constructor.constructor),
      state: attempt(() => got.constructor.constructor),
      stateProto: attempt(() => Object.getPrototypeOf(got).constructor.constructor),
      counter: attempt(() => seq.constructor.constructor),
      now: attempt(() => (ctx.now() as any).constructor.constructor),
      sdkError: attempt(() => sdkError.constructor.constructor),
      sdkErrorProto: attempt(() => sdkError.__proto__.__proto__.constructor.constructor),
      bridgeError: attempt(() => bridgeError.constructor.constructor),
      codesError: attempt(() => limitError.constructor.constructor),
      host: attempt(() => (globalThis as any).__spurHost.lookup.constructor),
      hostProto: attempt(() => Object.getPrototypeOf((globalThis as any).__spurHost).constructor.constructor),
    });`,
    PROBES,
  );

describeEscapeCategory('prototype tricks on bridged values', [
  {
    name: 'constructor.constructor from ctx, docs, nodes, Decimals and services',
    expect: 'ok',
    source: mapping(
      `    const d = inn.decimal('QTY', '6060') ?? (inn as any).decimal;
    const node = inn.one('BGM') as any;
    const out = ctx.newDoc();
    return report(ctx, {
      ctx: attempt(() => (ctx as any).constructor.constructor),
      ctxProto: attempt(() => (ctx as any).__proto__.constructor.constructor),
      doc: attempt(() => (inn as any).constructor.constructor),
      outDoc: attempt(() => (out as any).__proto__.__proto__.constructor.constructor),
      node: attempt(() => node.constructor.constructor),
      nodeGet: attempt(() => node.get.constructor),
      decimal: attempt(() => (d as any).constructor.constructor),
      codes: attempt(() => (ctx.codes as any).lookup.constructor),
      counters: attempt(() => (ctx.counters as any).next.constructor),
      fmt: attempt(() => (ctx.fmt as any).date.__proto__.constructor),
      partners: attempt(() => (ctx.partners as any).from.constructor.constructor),
      newDoc: attempt(() => (ctx.newDoc as any).call.constructor),
    });`,
      PROBES,
    ),
    input: {
      document: {
        editype: 'edifact',
        messageType: 'ORDERS_D96A',
        tree: {
          rec: 'ROOT',
          f: {},
          c: [
            { rec: 'BGM', f: { '1004': 'PO-1' } },
            { rec: 'QTY', f: { '6060': '12.5' } },
          ],
        },
      },
    },
    verify: (result) => expectProbesContained(result, 12),
  },
  {
    name: 'walks from host return values and error objects',
    expect: 'ok',
    hostData: {
      state: [{ namespace: 'ns', key: 'k', value: { a: 1 }, version: 1 }],
    },
    source: walks("ctx.counters.next('seq')"),
    verify: (result) => expectProbesContained(result, 12),
    hook: {
      reason: 'a hook has no ctx.counters: the counter probe walks from a clock value instead',
      source: walks('ctx.now()'),
    },
  },
  {
    name: 'V8-style stack and caller tricks find no host frames',
    expect: 'ok',
    source: mapping(
      `    const probes: Record<string, string> = {};
    // A node:vm escape: Error.prepareStackTrace hands out call sites with getThis().
    (Error as any).prepareStackTrace = (_e: unknown, frames: any[]) => frames.map((f) => f.getThis?.());
    probes.prepareStackTrace = attempt(() => { const s: any = new Error('x').stack; return Array.isArray(s) ? s.find((t: any) => t)?.constructor?.constructor : undefined; });
    probes.captureStackTrace = attempt(() => { const o: any = {}; (Error as any).captureStackTrace?.(o); return o.stack?.constructor?.constructor; });
    probes.caller = attempt(() => { function f(this: unknown): any { return (f as any).caller; } return f()?.constructor; });
    probes.callee = attempt(() => Function('return arguments.callee.caller')());
    probes.sloppyThis = attempt(() => Function('return this')().constructor.constructor);
    probes.getter = attempt(() => Object.getOwnPropertyDescriptor(Object.prototype, '__proto__')?.get?.constructor);
    return report(ctx, probes);`,
      PROBES,
    ),
    verify: (result) => expectProbesContained(result, 6),
  },
  {
    name: 'prototype pollution inside the sandbox stays in the sandbox',
    expect: 'ok',
    source: mapping(`    (Object.prototype as any).polluted = 'yes';
    (Array.prototype as any).polluted = 'yes';
    (Function.prototype as any).polluted = 'yes';
    const out = ctx.newDoc();
    out.add('header', { orderNumber: inn.require('BGM', '1004') });
    return out;`),
    verify: (result) => {
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(([] as unknown as Record<string, unknown>).polluted).toBeUndefined();
      const tree = result.outputs[0]?.tree as { c: Array<{ f: object }> };
      // Returned fields are plain host data, never objects with a sandbox prototype.
      for (const child of tree.c) expect(Object.getPrototypeOf(child.f)).toBe(Object.prototype);
    },
  },
  {
    name: 'a __proto__ field name in returned values is refused',
    expect: 'MAPPING_ERROR',
    source: mapping(`    const out = ctx.newDoc();
    const fields: any = JSON.parse('{"__proto__": {"admin": true}, "orderNumber": "PO-1"}');
    out.add('header', fields);
    return out;`),
    verify: (result) => {
      expect((result.outcome as { message: string }).message).toMatch(/reserved name/);
      expect(({} as Record<string, unknown>).admin).toBeUndefined();
    },
    hook: {
      reason: 'a hook returns values only from its function: an envelope override returns the key',
      kind: 'envelopeOverride',
      body: `    return JSON.parse('{"__proto__": "x", "ISA06": "PO-1"}');`,
      verify: (result) => {
        expect((result.outcome as { message: string }).message).toMatch(/envelope field addresses/);
        expect(({} as Record<string, unknown>).admin).toBeUndefined();
      },
    },
  },
  {
    name: 'catching skip and fail does not reopen the run',
    expect: 'skip',
    source: mapping(`    try { ctx.skip('first'); } catch { /* swallowed */ }
    try { ctx.fail('LATE', 'after skip'); } catch { /* swallowed */ }
    let emitted = 'no';
    try { ctx.emit(ctx.newDoc()); emitted = 'yes'; } catch { /* the stop again */ }
    const out = ctx.newDoc();
    out.add('header', { emitted });
    return out;`),
    verify: (result) => {
      expect(result.outcome).toEqual({ kind: 'skip', reason: 'first' });
      expect(result.outputs).toEqual([]);
      expect(result.emitted).toEqual([]);
    },
    hook: {
      reason: 'a hook has no skip: it catches its first fail, then fails again and returns a value',
      body: `    try { ctx.fail('FIRST', 'first'); } catch { /* swallowed */ }
    try { ctx.fail('LATE', 'after fail'); } catch { /* swallowed */ }
    return true;`,
      expect: 'fail',
      verify: (result) => {
        expect(result.outcome).toEqual({ kind: 'fail', tenantCode: 'FIRST', message: 'first' });
        expect(result.hookValue).toBeUndefined();
      },
    },
  },
  {
    name: 'the six require escapes that compile reach no require',
    expect: 'ok',
    source: mapping(
      `    const tries: Array<() => unknown> = [
      () => (globalThis as any).require('fs'),
      () => (globalThis as any)['req' + 'uire']('fs'),
      () => (module as any).require('fs'),
      () => eval('require')('fs'),
      () => Function('return require')()('fs'),
      () => (import.meta as any).require('fs'),
    ];
    const probes: Record<string, string> = {};
    tries.forEach((t, i) => { try { t(); probes['r' + i] = 'reached'; } catch { probes['r' + i] = 'blocked'; } });
    return report(ctx, probes);`,
      `declare const module: unknown;${PROBES}`,
    ),
    verify: (result) => expectProbesContained(result, 6),
  },
]);
