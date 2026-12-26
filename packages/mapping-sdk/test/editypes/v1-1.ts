// WP-701 AC4 (CR-043 point 3): the v1.1 editypes are SDK `Editype` values; other names are not.
// Every `@ts-expect-error` must find an error; test/compile.test.ts fails on any other error.
import { defineMapping, type Editype } from '@spur/mapping-sdk';

export const toExcel = defineMapping({
  from: { editype: 'json', messageType: 'acme_order_v1' },
  to: { editype: 'xlsx', messageType: 'acme_order_v1' },
  map: () => undefined,
});

export const v11: readonly Editype[] = ['idoc', 'tradacoms', 'xlsx', 'template'];

export const notExcel = defineMapping({
  from: { editype: 'json', messageType: 'acme_order_v1' },
  // @ts-expect-error 'excel' is not an editype; the spreadsheet editype is 'xlsx'
  to: { editype: 'excel', messageType: 'acme_order_v1' },
  map: () => undefined,
});
