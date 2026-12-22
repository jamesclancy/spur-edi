// Overlay fixtures over the packages/grammar-packs ORDERS D.96A sample, shared by the component
// tests and the Playwright specs (WP-510 test plan).
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { parse } from 'yaml';

export const ordersPack = parse(
  readFileSync(
    // node:url's URL: a DOM test environment replaces the global one.
    new NodeURL(
      '../../../../packages/grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml',
      import.meta.url,
    ),
    'utf8',
  ),
) as Record<string, unknown> & { records: Record<string, { fields: unknown[] }> };

export const HOSTILE =
  'Globex note <script>window.__pwned = 1</script> and [click me](javascript:window.__pwned=2).';

/**
 * A partner overlay: replaces the structure whole (SG2 without LOC), replaces NAD by id, and adds
 * documentation-only notes to UNS (fields restated one to one, Q-110).
 */
export const globexOverlay = {
  grammar: 1,
  editype: 'edifact',
  messageType: 'ORDERS_GLOBEX',
  version: 2,
  extends: 'edifact/ORDERS_D96A@1',
  title: 'Globex purchase order',
  structure: [
    { record: 'UNH', min: 1, max: 1 },
    { record: 'BGM', min: 1, max: 1 },
    { record: 'DTM', min: 1, max: 35 },
    { group: 'SG2', title: 'Parties', max: 9, children: [{ record: 'NAD', min: 1, max: 1 }] },
    {
      group: 'SG25',
      max: 9999,
      children: [
        { record: 'LIN', min: 1, max: 1 },
        { record: 'QTY', max: 99 },
      ],
    },
    { record: 'UNS', min: 1, max: 1 },
    { record: 'UNT', min: 1, max: 1 },
  ],
  records: {
    NAD: {
      title: 'Party (Globex)',
      fields: [
        {
          id: '3035',
          title: 'Party qualifier',
          type: 'AN',
          max: 3,
          req: true,
          codes: 'edifact_3035',
        },
      ],
    },
    UNS: {
      notes: 'Globex always sends S.',
      description: HOSTILE,
      fields: ordersPack.records.UNS?.fields,
    },
  },
};

const api = <T extends Record<string, unknown>>(over: T) => ({
  editype: 'EDIFACT',
  title: null,
  description: null,
  checksum: 'c'.repeat(64),
  extends: null,
  ...over,
});

export const PACK_ID = '018f0000-0000-7000-8000-00000000a001';
export const OVERLAY_ID = '018f0000-0000-7000-8000-00000000a002';
export const PUBLISHED_ID = '018f0000-0000-7000-8000-00000000a003';

/** Grammar objects as the GraphQL API returns them. */
export const packGrammar = api({
  id: PACK_ID,
  messageType: 'ORDERS_D96A',
  version: 1,
  status: 'PUBLISHED',
  shared: true,
  title: 'Purchase order (UN/EDIFACT ORDERS, D.96A)',
  body: ordersPack,
});

export const overlayGrammar = api({
  id: OVERLAY_ID,
  messageType: 'ORDERS_GLOBEX',
  version: 2,
  status: 'DRAFT',
  shared: false,
  title: 'Globex purchase order',
  body: globexOverlay,
  extends: packGrammar,
});

export const publishedGrammar = {
  ...(overlayGrammar as Record<string, unknown>),
  id: PUBLISHED_ID,
  version: 1,
  status: 'PUBLISHED',
  body: { ...globexOverlay, version: 1 },
};

/** The packages/grammar-packs JSON order sample, a mapping studio target (WP-511). */
export const jsonOrderPack = JSON.parse(
  readFileSync(
    new NodeURL(
      '../../../../packages/grammar-packs/samples/json/acme_order_v1.sample.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as Record<string, unknown>;

export const JSON_ORDER_ID = '018f0000-0000-7000-8000-00000000a004';

export const jsonOrderGrammar = api({
  id: JSON_ORDER_ID,
  editype: 'JSON',
  messageType: 'acme_order_v1',
  version: 1,
  status: 'PUBLISHED',
  shared: true,
  title: 'ACME order (JSON)',
  body: jsonOrderPack,
});

/** The section 10 example mapping (as settled by Q-233), ORDERS D.96A to the JSON order. */
export const SECTION_10_MAPPING = `import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    const po = inn.require('BGM', '1004');
    ctx.setBusinessRef(po);
    out.set('header', {
      orderNumber: po,
      orderDate: ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code },
    });
    for (const lin of inn.all('SG25/LIN')) {
      const qty = lin.one('QTY[C186.6063=21]');
      if (!qty) return ctx.fail('NO_ORDER_QTY', \`line \${lin.get('1082')} has no ordered quantity\`);
      out.add('lines').add('line', {
        lineNumber: lin.get('1082'),
        item: lin.get('C212.7140'),
        quantity: qty.get('C186.6060'),
      });
    }
    return out;
  },
});
`;
