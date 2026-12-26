// AC4: misuse the SDK contract must reject. Every `@ts-expect-error` below must find an error;
// an unused directive is itself a compile error, so test/compile.test.ts fails if one passes.
import { type Doc, type DocNode, defineMapping, type MapContext } from '@spur/mapping-sdk';

declare const ctx: MapContext;
declare const node: DocNode;
declare const doc: Doc;

// AC4 ctx.fail returns never, so its result cannot be used as a value.
// @ts-expect-error a `never` result has no members to use
const failed: string = ctx.fail('CODE', 'message').toString();

// AC4 defineMapping needs `to`.
// @ts-expect-error property 'to' is missing
defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  map: () => undefined,
});

// AC4 DocNode.set does not take a boolean.
// @ts-expect-error boolean is not string | number | Decimal | null
node.set('1082', true);

// AC4 counters reset is never, daily or yearly.
// @ts-expect-error 'monthly' is not a reset period
ctx.counters.next('invoice', { reset: 'monthly' });

// AC4 map returns void, a Doc or Doc[]; never a string.
defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  // @ts-expect-error string is not void | Doc | Doc[]
  map: () => 'done',
});

// Editype is closed to the v1.1 values (Q-014, CR-043).
defineMapping({
  // @ts-expect-error 'idoc-xml' is not an editype
  from: { editype: 'idoc-xml', messageType: 'ORDERS05' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map: () => undefined,
});

// Fields values are scalars, Decimal, null, nested Fields or arrays; never a boolean.
// @ts-expect-error boolean is not a field value
doc.set('order', { urgent: true });

// REQ-SCR-004: now() is a string, not a Date.
// @ts-expect-error string has no getTime
ctx.now().getTime();

export { failed };
