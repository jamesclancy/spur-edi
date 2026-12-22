import { toIsoDate } from '@lib/dates';
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    out.set('order', { date: toIsoDate(inn.value('DTM', 'C507.2380') ?? '') });
    return out;
  },
});
