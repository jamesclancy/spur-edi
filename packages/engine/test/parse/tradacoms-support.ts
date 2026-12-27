// Shared by the TRADACOMS tests (WP-703): an invented message type in a real envelope (Q-740),
// partners with TRADACOMS location numbers, inbound transmissions and an outbound profile.
import { readFileSync } from 'node:fs';
import type { CompleteEnvelopeSettings } from '@spur/domain';
import { type GrammarDocument, parseGrammar } from '@spur/grammar';
import type { CompiledPartner, ScriptOutputDocument } from '@spur/ports';
import { BUYER, grammarRow, PARTNERS, parseFile, parseWorld } from './support.ts';

/** An invented message type inside a real envelope (Q-740). */
export const WIDGET: GrammarDocument = parseGrammar(
  `
grammar: 1
editype: tradacoms
messageType: WIDGET_1
version: 1
syntax:
  separators: { segment: "'", element: "+", component: ":", release: "?", tag: "=" }
envelope: { kind: tradacoms, documentStart: MHD, documentEnd: MTR }
structure:
  - { record: MHD, min: 1, max: 1 }
  - { record: WID, min: 1, max: 1 }
  - { record: MTR, min: 1, max: 1 }
records:
  MHD:
    fields:
      - { id: msgRef, type: N, max: 12, req: true }
      - id: type
        composite:
          - { id: code, type: AN, max: 6, req: true }
          - { id: version, type: N, max: 1, req: true }
  WID:
    fields:
      - { id: code, type: AN, max: 14, req: true }
      - { id: qty, type: N, max: 6 }
  MTR:
    fields:
      - { id: count, type: N, max: 10, req: true }
`,
  'yaml',
);

/** The STX codes of BUYER (the sender) and SUPPLIER (the receiver). */
export const BUYER_CODE = '5012345000017';
export const SUPPLIER_CODE = '5012345000024';

/** BUYER and SUPPLIER with their TRADACOMS location numbers; TRADACOMS has no qualifier. */
export const TRADACOMS_PARTNERS: CompiledPartner[] = PARTNERS.map((p) => ({
  ...p,
  identifiers: [
    ...p.identifiers,
    { standard: 'tradacoms', qualifier: '', value: p.id === BUYER ? BUYER_CODE : SUPPLIER_CODE },
  ],
}));

/** Message `n` of a transmission. */
export const widget = (n: number, code = `W-${n}`): string =>
  `MHD=${n}+WIDGET:1'WID=${code}+${n}'MTR=3'`;

/** A transmission from BUYER to SUPPLIER around the messages. */
export const transmission = (messages: readonly string[], ref = 'TX0001', sender = BUYER_CODE) =>
  `STX=ANA:1+${sender}:BUYER CO+${SUPPLIER_CODE}:SUPPLIER CO+261226:093000+${ref}'${messages.join('')}END=${messages.length}'`;

export const THREE = transmission([widget(1), widget(2), widget(3)]);

export type TradacomsSettings = Extract<CompleteEnvelopeSettings, { editype: 'tradacoms' }>;

/** Our profile: we send as SPUR to BUYER, the inbound sender (REQ-PRT-003). */
export const TRADACOMS_SETTINGS: TradacomsSettings = {
  editype: 'tradacoms',
  syntaxIdentifier: 'ANA',
  sender: { code: SUPPLIER_CODE, name: 'SPUR' },
  receiver: { code: BUYER_CODE, name: 'BUYER CO' },
};

/** A mapping's WIDGET message, with a reference and a count the writer must replace. */
export const widgetOut = (code: string): ScriptOutputDocument => ({
  editype: 'tradacoms',
  messageType: 'WIDGET_1',
  tree: {
    rec: 'WIDGET_1',
    f: {},
    c: [
      { rec: 'MHD', f: { msgRef: '99', type: { code: 'WIDGET', version: '1' } } },
      { rec: 'WID', f: { code } },
      { rec: 'MTR', f: { count: '0' } },
    ],
  },
});

/** WP-703b: the invented header, detail and trailer grammars of grammar-packs (Q-740, Q-895). */
export const FILE_GRAMMARS: Record<
  'WIDHDR_1' | 'WIDGET_1' | 'WIDTLR_1' | 'WIDVAT_1',
  GrammarDocument
> = Object.fromEntries(
  (['WIDHDR_1', 'WIDGET_1', 'WIDTLR_1', 'WIDVAT_1'] as const).map((type) => [
    type,
    parseGrammar(
      readFileSync(
        new URL(`../../../grammar-packs/golden/tradacoms-grammars/${type}.yaml`, import.meta.url),
        'utf8',
      ),
      'yaml',
    ),
  ]),
) as Record<'WIDHDR_1' | 'WIDGET_1' | 'WIDTLR_1' | 'WIDVAT_1', GrammarDocument>;

/** A mapping's message of an invented type with one body record, numbers left for the writer. */
export const fileOut = (
  messageType: string,
  rec: string,
  f: Record<string, string>,
): ScriptOutputDocument => {
  const [code = '', version = ''] = messageType.split('_');
  return {
    editype: 'tradacoms',
    messageType,
    tree: {
      rec: messageType,
      f: {},
      c: [
        { rec: 'MHD', f: { msgRef: '99', type: { code, version } } },
        { rec, f },
        { rec: 'MTR', f: { count: '0' } },
      ],
    },
  };
};

export const header = (ref: string) => fileOut('WIDHDR_1', 'WHH', { fileRef: ref });
export const detail = (code: string) => fileOut('WIDGET_1', 'WID', { code });
export const trailer = (code: string, total?: string) =>
  fileOut('WIDTLR_1', 'WID', total === undefined ? { code } : { code, total });
export const vat = (amount: string) => fileOut('WIDVAT_1', 'WVT', { rate: 'S', amount });

/**
 * Reads an outbound transmission through the inbound path; returns the documents' message types
 * in file order, and throws if the file or any document has an error.
 */
export async function readBack(text: string): Promise<string[]> {
  const grammars = [WIDGET, FILE_GRAMMARS.WIDHDR_1, FILE_GRAMMARS.WIDTLR_1, FILE_GRAMMARS.WIDVAT_1];
  const reader = await parseWorld({
    grammars: grammars.map((g) => grammarRow(g)),
    partners: TRADACOMS_PARTNERS,
  });
  const { failed, file, documents } = await parseFile(reader, text);
  const errors = [file, ...documents].filter((a) => a?.error !== undefined);
  if (failed.length > 0 || errors.length > 0) throw new Error('The file does not read back');
  return documents.map((d) => d.messageType ?? '');
}
