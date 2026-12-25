import { afterEach, describe, expect, it } from 'vitest';
import type { HookDef, HookFileInfo, HookKind } from '../../index.js';
import {
  defineHook,
  defineMapping,
  type RunInput,
  type RunResult,
  runMapping,
  runScript,
  type SdkHost,
} from '../../src/runtime/index.ts';
import { CASES } from '../conformance/cases.ts';
import { caseInput } from '../conformance/drivers.ts';

// WP-209: `defineHook` and the hook entry of the SDK runtime (CR-030), in Node. The sandbox path,
// the host's checks of the value and the error outcomes are tested in packages/script-runtime.

const base = caseInput(CASES[0] as (typeof CASES)[number]);
const calls: unknown[][] = [];
const record =
  <T>(name: string, value: T) =>
  (...args: unknown[]): T => {
    calls.push([name, ...args]);
    return value;
  };
const host: SdkHost = {
  chain: record('chain', undefined),
  lookup: (list, key, column) => record('lookup', key === 'K' ? 'V' : null)(list, key, column),
  reverse: record('reverse', 'R'),
  now: () => '2026-12-22T10:30:00.000Z',
  log: record('log', undefined),
  counterNext: record('counterNext', '7'),
  stateGet: (ns, key) => record('stateGet', key === 'k' ? '"v"' : null)(ns, key),
  stateSet: record('stateSet', undefined),
  stateDelete: record('stateDelete', undefined),
};
afterEach(() => {
  calls.length = 0;
});

const FILE: HookFileInfo = {
  editype: 'x12',
  messageType: '850',
  artifactId: '0190a000-0000-7000-8000-0000000000c1',
  controlRef: '000000123',
};
const orders = (po: string): RunInput['document'] => ({
  editype: 'edifact',
  messageType: 'ORDERS_D96A',
  tree: { rec: 'ROOT', f: {}, c: [{ rec: 'BGM', f: { '1004': po } }] },
});

function input(kind: HookKind, extra: Partial<RunInput> = {}): string {
  const hook = kind === 'outboundFilename' ? { kind, file: FILE } : { kind };
  return JSON.stringify({ ...base, kind: 'hook', hook, ...extra });
}
const run = (def: unknown, kind: HookKind, extra: Partial<RunInput> = {}) =>
  JSON.parse(runScript(def, input(kind, extra), host)) as RunResult;
const errorOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error('expected an error');
};

describe('WP-209 defineHook and the hook entry', () => {
  it('CR-030 defineHook checks the shape and returns its argument', () => {
    const ok: HookDef[] = [
      { kind: 'outboundFilename', filename: () => 'x' },
      { kind: 'routeFilter', matches: () => true },
      { kind: 'envelopeOverride', fields: () => ({}) },
    ];
    for (const def of ok) expect(defineHook(def)).toBe(def);
    const bad: unknown[] = [
      null,
      'x',
      [],
      {},
      { kind: 'mapping', map() {} },
      { kind: 'outboundFilename', matches: () => true },
      { kind: 'routeFilter', matches: 'yes' },
      { kind: 'envelopeOverride' },
    ];
    for (const value of bad) {
      expect(
        errorOf(() => defineHook(value as HookDef)),
        JSON.stringify(value),
      ).toMatchObject({
        code: 'MAPPING_ERROR',
      });
    }
  });

  it('REQ-SCR-012 CR-030 AC1 a filename hook gets the frozen file and returns its name, with no documents', () => {
    let frozen = false;
    const def = defineHook({
      kind: 'outboundFilename',
      filename(file) {
        frozen = Object.isFrozen(file);
        return `ORD_${file.controlRef}.edi`;
      },
    });
    const result = run(def, 'outboundFilename');
    expect(frozen).toBe(true);
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.hook?.value).toBe('ORD_000000123.edi');
    expect(result.hook?.source).toContain('ORD_');
    expect(result).toMatchObject({ outputs: [], emitted: [], chained: [] });
  });

  it('REQ-SCR-012 CR-030 AC1 a filename hook needs input.hook.file', () => {
    const def = defineHook({ kind: 'outboundFilename', filename: () => 'x' });
    expect(
      errorOf(() => run(def, 'outboundFilename', { hook: { kind: 'outboundFilename' } })),
    ).toMatchObject({ code: 'MAPPING_ERROR', message: expect.stringMatching(/hook\.file/) });
  });

  it('REQ-SCR-012 CR-030 AC2 a route filter reads the document; an override returns fields', () => {
    const filter = defineHook({
      kind: 'routeFilter',
      matches: (doc) => doc.value('BGM', '1004') === 'PO-1',
    });
    expect(run(filter, 'routeFilter', { document: orders('PO-1') }).hook?.value).toBe(true);
    expect(run(filter, 'routeFilter', { document: orders('PO-2') }).hook?.value).toBe(false);
    const override = defineHook({ kind: 'envelopeOverride', fields: () => ({ ISA06: 'ACME' }) });
    expect(run(override, 'envelopeOverride').hook?.value).toEqual({ ISA06: 'ACME' });
  });

  it('REQ-SCR-012 CR-030 AC3 a value of the wrong type is reported by type, never by content', () => {
    const cases: Array<[HookKind, unknown, RegExp]> = [
      ['outboundFilename', 42, /^a number, not a string$/],
      ['routeFilter', 'true', /^a string, not a boolean$/],
      ['routeFilter', undefined, /^undefined, not a boolean$/],
      ['envelopeOverride', ['x'], /^an array, not a plain object$/],
      ['envelopeOverride', { ISA06: 1 }, /value at one address is a number/],
      ['envelopeOverride', new Date(0), /not a plain object/],
    ];
    const fn = { outboundFilename: 'filename', routeFilter: 'matches', envelopeOverride: 'fields' };
    for (const [kind, value, problem] of cases) {
      const def = defineHook({ kind, [fn[kind]]: () => value } as unknown as HookDef);
      const result = run(def, kind);
      expect(result.outcome).toEqual({ kind: 'ok' });
      expect(result.hook?.value, String(value)).toBeUndefined();
      expect(result.hook?.problem, String(value)).toMatch(problem);
    }
  });

  it('REQ-SCR-012 CR-030 AC5 the default export must be a defineHook result of the asked kind', () => {
    const mapping = defineMapping({
      from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
      to: { editype: 'json', messageType: 'out' },
      map: () => undefined,
    });
    expect(errorOf(() => run(mapping, 'routeFilter')).message).toMatch(/defineMapping result/);
    expect(
      errorOf(() => run({ kind: 'routeFilter', matches: () => true }, 'routeFilter')).message,
    ).toMatch(/not a defineHook result/);
    const filter = defineHook({ kind: 'routeFilter', matches: () => true });
    expect(errorOf(() => run(filter, 'outboundFilename'))).toMatchObject({
      code: 'MAPPING_ERROR',
      message: expect.stringMatching(/routeFilter hook, but a outboundFilename hook/),
    });
    // A mapping run refuses a hook and an input asking for one.
    expect(errorOf(() => runMapping(filter as never, JSON.stringify(base), host)).message).toMatch(
      /defineHook result, not defineMapping/,
    );
    expect(
      errorOf(() =>
        runMapping(mapping, JSON.stringify({ ...base, hook: { kind: 'routeFilter' } }), host),
      ).message,
    ).toMatch(/cannot run as a hook/);
  });

  it('REQ-SCR-012 Q-232 AC6 the hook context is read-only and its reads work', () => {
    let keys = '';
    let state = '';
    const def = defineHook({
      kind: 'envelopeOverride',
      fields(doc, ctx) {
        keys = Object.keys(ctx).sort().join(',');
        state = Object.keys(ctx.state).join(',');
        const c = ctx as unknown as Record<string, unknown>;
        for (const name of ['emit', 'chain', 'skip', 'newDoc', 'counters', 'setBusinessRef']) {
          if (c[name] !== undefined) throw new Error(`ctx.${name} is defined`);
        }
        ctx.log.info('ran');
        doc.set('BGM', { '1004': 'CHANGED' });
        return {
          ISA06: String(ctx.codes.lookup('l', 'K')),
          ISA07: String(ctx.state.get('ns', 'k')),
          GS02: ctx.now(),
          GS03: ctx.fmt.pad('7', 3, '0'),
        };
      },
    });
    const result = run(def, 'envelopeOverride');
    expect(keys).toBe('codes,envelope,fail,fmt,log,now,partners,route,state');
    expect(state).toBe('get');
    expect(result.hook?.value).toEqual({
      ISA06: 'V',
      ISA07: 'v',
      GS02: '2026-12-22T10:30:00.000Z',
      GS03: '007',
    });
    // The hook's own source text names it; nothing else in the result does.
    expect(JSON.stringify({ ...result, hook: { value: result.hook?.value } })).not.toContain(
      'CHANGED',
    );
    expect(calls.map((c) => c[0])).toEqual(['log', 'lookup', 'stateGet']);
  });

  it('SPEC-Q-390 AC7 ctx.fail ends the hook with a fail outcome and no value', () => {
    const def = defineHook({
      kind: 'routeFilter',
      matches(_doc, ctx) {
        try {
          ctx.fail('X1', 'm');
        } catch {
          // The outcome is kept.
        }
        return true;
      },
    });
    const result = run(def, 'routeFilter');
    expect(result.outcome).toEqual({ kind: 'fail', tenantCode: 'X1', message: 'm' });
    expect(result.hook).toBeUndefined();
    const missing = defineHook({
      kind: 'routeFilter',
      matches: (doc) => doc.require('NOPE', '1') === '',
    });
    expect(errorOf(() => run(missing, 'routeFilter'))).toMatchObject({ code: 'FIELD_MISSING' });
  });
});
