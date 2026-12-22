import { defineMapping } from '@spur/mapping-sdk';

interface Line {
  qty: number;
}

function check(line: Line): void {
  if (line.qty < 0) {
    throw new Error(`negative quantity ${line.qty}`);
  }
}

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map() {
    check({ qty: -1 });
  },
});
