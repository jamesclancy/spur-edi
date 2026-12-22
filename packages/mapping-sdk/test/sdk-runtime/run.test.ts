import { afterEach, describe, expect, it } from 'vitest';
import type { MappingDef } from '../../index.js';
import {
  defineMapping,
  type RunResult,
  runMapping,
  type SdkHost,
} from '../../src/runtime/index.ts';
import { CASES } from '../conformance/cases.ts';
import { caseInput } from '../conformance/drivers.ts';

const input = caseInput(CASES[0] as (typeof CASES)[number]);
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
  stateGet: (ns, key) => record('stateGet', key === 'k' ? '{"a":1}' : null)(ns, key),
  stateSet: record('stateSet', undefined),
  stateDelete: record('stateDelete', undefined),
};
afterEach(() => {
  calls.length = 0;
});

const def = (map: MappingDef['map']): MappingDef =>
  defineMapping({
    from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
    to: { editype: 'json', messageType: 'out' },
    map,
  });
const run = (map: MappingDef['map'], limits = input.limits) =>
  JSON.parse(runMapping(def(map), JSON.stringify({ ...input, limits }), host)) as RunResult;
const errorOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error('expected an error');
};

describe('WP-203 context core and prelude entry', () => {
  it('section 10 defineMapping checks the shape and returns its argument', () => {
    const ok = {
      from: { editype: 'x12', messageType: 'A' },
      to: { editype: 'raw', messageType: 'B' },
      map() {},
    };
    expect(defineMapping(ok as MappingDef)).toBe(ok);
    const bad: unknown[] = [
      null,
      'x',
      { ...ok, from: null },
      { ...ok, from: { editype: 'pdf', messageType: 'A' } },
      { ...ok, to: { editype: 'json', messageType: '' } },
      { ...ok, map: 'nope' },
    ];
    for (const value of bad) {
      expect(
        errorOf(() => defineMapping(value as MappingDef)),
        JSON.stringify(value),
      ).toMatchObject({
        code: 'MAPPING_ERROR',
      });
    }
  });

  it('section 10 newDoc defaults to the mapping target and checks an explicit target', () => {
    const result = run((_inn, ctx) => [
      ctx.newDoc(),
      ctx.newDoc({ editype: 'csv', messageType: 'c' }),
    ]);
    expect(result.outputs.map((d) => [d.editype, d.messageType, d.tree.rec])).toEqual([
      ['json', 'out', 'out'],
      ['csv', 'c', 'c'],
    ]);
    for (const target of [
      'json',
      { editype: 'pdf', messageType: 'x' },
      { editype: 'json', messageType: 1 },
    ]) {
      expect(
        errorOf(() => run((_inn, ctx) => ctx.newDoc(target as never))),
        JSON.stringify(target),
      ).toMatchObject({ code: 'MAPPING_ERROR' });
    }
  });

  it('section 10 emit, chain, setBusinessRef, skip and fail validate their arguments', () => {
    const bad: Array<MappingDef['map']> = [
      (_i, ctx) => ctx.emit(ctx.newDoc(), 'opts' as never),
      (_i, ctx) => ctx.emit(ctx.newDoc(), { toPartner: 1 as never }),
      (_i, ctx) => ctx.chain(ctx.newDoc(), { alt: null as never }),
      (_i, ctx) => ctx.chain({} as never),
      (_i, ctx) => ctx.setBusinessRef(null as never),
      (_i, ctx) => ctx.skip(1 as never),
      (_i, ctx) => ctx.fail('', 'm'),
      (_i, ctx) => ctx.fail('C', null as never),
      () => 'not a doc' as never,
      () => [{}] as never,
    ];
    for (const map of bad)
      expect(
        errorOf(() => run(map)),
        String(map),
      ).toMatchObject({ code: 'MAPPING_ERROR' });
    expect(run((_i, ctx) => ctx.emit(ctx.newDoc(), null as never)).emitted).toHaveLength(1);
    expect(run(() => null as never).outputs).toEqual([]);
  });

  it('REQ-SCR-003 chain asks the host first; emit may stop at maxOutputDocuments', () => {
    const chained = run((_i, ctx) => ctx.chain(ctx.newDoc(), { alt: 'a' }));
    expect(calls).toEqual([['chain']]);
    expect(chained.chained[0]).toMatchObject({ alt: 'a' });
    const refusing: SdkHost = {
      ...host,
      chain: () => {
        throw new Error('limit');
      },
    };
    expect(() =>
      runMapping(
        def((_i, ctx) => ctx.chain(ctx.newDoc())),
        JSON.stringify(input),
        refusing,
      ),
    ).toThrow('limit');
    const limited = { maxOutputDocuments: 1, maxChainDepth: 5 };
    expect(
      errorOf(() =>
        run((_i, ctx) => {
          ctx.emit(ctx.newDoc());
          ctx.emit(ctx.newDoc());
        }, limited),
      ),
    ).toMatchObject({
      code: 'MAPPING_LIMIT',
      message: expect.stringMatching(/maxOutputDocuments/),
    });
  });

  it('WP-204 interim: codes, counters, state, log and now forward to the bridge', () => {
    const result = run((_i, ctx) => {
      const out = ctx.newDoc();
      out.add('r', {
        lookup: ctx.codes.lookup('l', 'K', 'c'),
        reverse: ctx.codes.reverse('l', 'V'),
        require: ctx.codes.require('l', 'K'),
        next: ctx.counters.next('seq'),
        padded: ctx.counters.next('seq', { pad: 3 }),
        state: JSON.stringify(ctx.state.get('n', 'k')),
        none: String(ctx.state.get('n', 'x')),
        now: ctx.now(),
      });
      ctx.state.set('n', 'k', { b: 2 }, { ttlSeconds: 5 });
      ctx.state.set('n', 'j', 1);
      ctx.state.delete('n', 'k');
      ctx.log.info('i', { a: 1 });
      ctx.log.warn('w');
      return out;
    });
    expect(result.outputs[0]?.tree.c?.[0]?.f).toEqual({
      lookup: 'V',
      reverse: 'R',
      require: 'V',
      next: '7',
      padded: '007',
      state: '{"a":1}',
      none: 'null',
      now: '2026-12-22T10:30:00.000Z',
    });
    expect(calls).toContainEqual(['stateSet', 'n', 'k', '{"b":2}', 5]);
    expect(calls).toContainEqual(['stateSet', 'n', 'j', '1', undefined]);
    expect(calls).toContainEqual(['stateDelete', 'n', 'k']);
    expect(calls).toContainEqual(['log', 'info', 'i', '{"a":1}']);
    expect(calls).toContainEqual(['log', 'warn', 'w', undefined]);
    expect(
      errorOf(() =>
        run((_i, ctx) => {
          ctx.codes.require('l', 'missing');
        }),
      ),
    ).toMatchObject({
      code: 'MAPPING_ERROR',
    });
  });

  it('REQ-SCR-005 the prelude entry sets the SDK binding and run on globalThis', async () => {
    const g = globalThis as Record<string, unknown>;
    g.__spurHost = host;
    try {
      await import('../../src/runtime/prelude.ts');
      const sdk = g.__spurSdk as { defineMapping: typeof defineMapping };
      const prelude = g.__spurPrelude as { run(m: unknown, json: string): string };
      expect(Object.isFrozen(sdk) && Object.isFrozen(prelude)).toBe(true);
      const mapping = sdk.defineMapping(def((_i, ctx) => ctx.chain(ctx.newDoc())));
      expect(JSON.parse(prelude.run(mapping, JSON.stringify(input))).chained).toHaveLength(1);
      expect(calls).toEqual([['chain']]);
    } finally {
      for (const key of ['__spurHost', '__spurSdk', '__spurPrelude']) delete g[key];
    }
  });
});
