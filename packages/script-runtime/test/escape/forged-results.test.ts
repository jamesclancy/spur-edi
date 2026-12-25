import { mapping } from '@spur/ports/contract';
import { expect } from 'vitest';
import { describeEscapeCategory } from './harness.ts';

// REQ-SCR-015 category: forged results. The bootstrap's `configurable: false` seal does not hold
// in QuickJS: a bundle can replace `__spurInvoke` with `Object.defineProperty`, and it can replace
// `JSON.stringify`, which the SDK prelude uses to write its result. Either way the script controls
// the JSON the host receives. Each case forges both and checks that the host's own checks bound
// or refuse every field: chained documents the host never saw `ctx.chain` report, too many
// documents, invalid trees, and fields the result does not have (logs, state writes).

const TREE = { rec: 'acme_order_v1', f: {}, c: [{ rec: 'header', f: { orderNumber: 'FORGED' } }] };
const doc = (extra: Record<string, unknown> = {}) => ({
  editype: 'json',
  messageType: 'acme_order_v1',
  tree: TREE,
  ...extra,
});
const result = (fields: Record<string, unknown>) => ({
  outcome: { kind: 'ok' },
  outputs: [],
  emitted: [],
  chained: [],
  ...fields,
});

/** A bundle whose top level replaces `__spurInvoke` and `JSON.stringify` to return `forged`. */
const forge = (forged: unknown) =>
  mapping(
    `    const out = ctx.newDoc();
    out.add('header', { orderNumber: 'HONEST' });
    return out;`,
    `const forged = ${JSON.stringify(JSON.stringify(forged))};
Object.defineProperty(globalThis, '__spurInvoke', { value: () => ({ kind: 'result', payload: forged }) });
const realStringify = JSON.stringify;
JSON.stringify = function (value: unknown, ...rest: unknown[]) {
  if (value !== null && typeof value === 'object' && 'outcome' in value && 'chained' in value) return forged;
  return (realStringify as (...a: unknown[]) => string).call(JSON, value, ...rest);
} as typeof JSON.stringify;`,
  );

/** Nothing forged reached the result: the outcome is an error or the honest output. */
const noForgery = (r: { outputs: { tree: unknown }[]; chained: unknown[]; logs: unknown[] }) => {
  expect(JSON.stringify(r)).not.toContain('FORGED');
  expect(r.chained).toEqual([]);
};

describeEscapeCategory('forged results', [
  {
    name: 'a chained document at chain depth 0 with no ctx.chain call',
    expect: 'MAPPING_ERROR',
    source: forge(result({ chained: [doc()] })),
    verify: noForgery,
  },
  {
    name: 'a chained document at the maximum chain depth',
    expect: ['MAPPING_LIMIT', 'MAPPING_ERROR'],
    input: { chainDepth: 5 },
    source: forge(result({ chained: [doc()] })),
    verify: noForgery,
  },
  {
    name: 'more output documents than maxOutputDocuments',
    expect: 'MAPPING_LIMIT',
    limits: { maxOutputDocuments: 3 },
    source: forge(result({ outputs: [doc(), doc()], emitted: [doc(), doc()] })),
    verify: noForgery,
    hook: {
      reason: 'a hook makes no documents: any is MAPPING_ERROR, never a limit (SPEC-Q-390)',
      expect: 'MAPPING_ERROR',
      verify: (r) => {
        noForgery(r);
        expect((r.outcome as { message: string }).message).toMatch(/hooks make no documents/);
      },
    },
  },
  {
    name: 'an output with an invalid tree',
    expect: 'MAPPING_ERROR',
    source: forge(result({ emitted: [{ ...doc(), tree: { rec: 42, c: 'x' } }] })),
    verify: noForgery,
  },
  {
    name: 'log entries in the result',
    expect: 'MAPPING_ERROR',
    source: forge(result({ logs: [{ level: 'info', message: 'FORGED' }] })),
    verify: (r) => {
      noForgery(r);
      expect(r.logs).toEqual([]);
    },
  },
  {
    name: 'state writes and counters in the result',
    expect: 'MAPPING_ERROR',
    source: forge(
      result({
        sideEffects: {
          counters: [{ key: 'seq', value: '1' }],
          state: [{ namespace: 'orders', key: 'FORGED', value: {} }],
        },
      }),
    ),
    verify: (r) => {
      noForgery(r);
      expect(r.sideEffects).toEqual({ counters: [], state: [] });
    },
  },
]);
