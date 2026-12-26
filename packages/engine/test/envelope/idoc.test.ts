// WP-704: an outbound IDoc's control record from the envelope profile and the counter (REQ-ENV-003,
// REQ-ENV-005, section 9 "Envelope data" and "Writer").
import { readFileSync } from 'node:fs';
import type { CompleteEnvelopeSettings } from '@spur/domain';
import { parseGrammar } from '@spur/grammar';
import type { ScriptOutputDocument } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { TENANT } from '../framework/support.ts';
import { ALL_GRAMMARS, BUYER, grammarRow } from '../parse/support.ts';
import { outboundWorld, profile, send } from './support.ts';

const ZZDEMO01 = parseGrammar(
  readFileSync(
    new URL('../../../grammar-packs/samples/idoc/ZZDEMO01.sample.yaml', import.meta.url),
    'utf8',
  ),
  'yaml',
);

const IDOC_SETTINGS: Extract<CompleteEnvelopeSettings, { editype: 'idoc' }> = {
  editype: 'idoc',
  sender: { port: 'SPURPORT', partnerType: 'LS', partnerNumber: 'SPUR' },
  receiver: { port: 'SAPDEMO', partnerType: 'LS', partnerNumber: 'DEMORCV' },
  messageType: 'ZDEMO',
  basicType: 'ZZDEMO01',
};

/** A mapping's IDoc, with control record values the envelope step must replace. */
const idocOrder = (): ScriptOutputDocument => ({
  editype: 'idoc',
  messageType: 'ZZDEMO01',
  tree: {
    rec: 'ZZDEMO01',
    f: {},
    c: [
      { rec: 'EDI_DC40', f: { DOCNUM: '9', SNDPRN: 'MAPPING', IDOCTYP: 'OTHER' } },
      { rec: 'Z1HEAD', f: { ORDNO: 'DEMO-1' } },
      {
        rec: 'LINES',
        f: {},
        c: [{ rec: 'Z1ITEM', f: { LINENO: '1', ITEM: { CODE: 'ACME-42' }, QTY: '5' } }],
      },
    ],
  },
});

const world = (settings: CompleteEnvelopeSettings = IDOC_SETTINGS) =>
  outboundWorld([idocOrder()], {
    grammars: [...ALL_GRAMMARS, ZZDEMO01].map((g) => grammarRow(g)),
    envelopeProfiles: [profile('p-idoc', settings)],
  });

const column = (line: string, start: number, length: number) =>
  line.slice(start - 1, start - 1 + length);

describe('IDoc envelope (WP-704 AC4)', () => {
  it('REQ-ENV-003 REQ-ENV-005 AC4 the control record carries the profile fields and a counter DOCNUM', async () => {
    const w = await world({ ...IDOC_SETTINGS, extension: 'ZEXT1' });
    await w.adapters.tracking.resetCounter(TENANT, `ctl:idoc:document:${BUYER}`, 41n);
    const { failed, files, contents } = await send(w);
    expect(failed).toEqual([]);
    expect(files).toMatchObject([{ controlRef: '42', editype: 'idoc', toPartnerId: BUYER }]);
    const [control = '', head = '', item = ''] = (contents[0] ?? '').split('\n');
    // The section 9 columns, with the blank columns between them squeezed to one space.
    expect(control).toHaveLength(464);
    expect(control.replace(/ +/g, ' ')).toBe(
      'EDI_DC40 0000000000000042 SAPDEMO LSDEMORCV SPURPORT LSSPUR ZDEMO ZZDEMO01ZEXT1 ',
    );
    expect([column(control, 191, 10), column(control, 424, 8)]).toEqual(['SPUR      ', 'ZZDEMO01']);
    // Each data record repeats DOCNUM and is numbered in order.
    expect(column(head, 14, 22)).toBe('0000000000000042000001');
    expect(column(item, 14, 22)).toBe('0000000000000042000002');
  });

  it('REQ-ENV-003 AC4 each IDoc takes the next number of the receiving partner', async () => {
    const w = await world();
    await send(w);
    const { files } = await send(w);
    expect(files[0]?.controlRef).toBe('2');
  });

  it('REQ-ENV-005 AC4 an incomplete IDoc profile is CONFIG_INVALID', async () => {
    const { basicType: _basicType, ...partial } = IDOC_SETTINGS;
    const w = await outboundWorld([idocOrder()], {
      grammars: [...ALL_GRAMMARS, ZZDEMO01].map((g) => grammarRow(g)),
      envelopeProfiles: [
        { id: 'p', editype: 'idoc', settings: partial as unknown as CompleteEnvelopeSettings },
      ],
    });
    const { documents } = await send(w);
    expect(documents[0]).toMatchObject({ status: 'error', error: { code: 'CONFIG_INVALID' } });
  });
});
