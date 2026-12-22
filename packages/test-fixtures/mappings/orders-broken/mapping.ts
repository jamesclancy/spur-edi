import { readFileSync } from 'node:fs';
import { defineMapping } from '@spur/mapping-sdk';

// Does not compile: node:fs is not an allowed import (REQ-SCR-001).
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(_inn, ctx) {
    readFileSync('/etc/hosts');
    return ctx.newDoc();
  },
});
