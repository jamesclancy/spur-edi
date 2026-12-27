// WP-703b: one TRADACOMS transmission from messages that each have their own grammar (Q-895
// option A point 3, section 9 "TRADACOMS", Q-825, Q-887). The message types are invented (Q-740).
import { type GrammarDocument, grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import { type Node, writeTradacomsTransmission } from '../src/index.ts';

/** An invented message grammar: MHD, one body record with `fields`, MTR. */
function grammar(messageType: string, body: string, fields: string[], charset?: string) {
  const doc: GrammarDocument = parseGrammar(
    JSON.stringify({
      grammar: 1,
      editype: 'tradacoms',
      messageType,
      version: 1,
      syntax: {
        separators: { segment: "'", element: '+', component: ':', release: '?', tag: '=' },
        ...(charset === undefined ? {} : { charset }),
      },
      envelope: { kind: 'tradacoms', documentStart: 'MHD', documentEnd: 'MTR' },
      structure: [
        { record: 'MHD', min: 1, max: 1 },
        { record: body, min: 1, max: 1 },
        { record: 'MTR', min: 1, max: 1 },
      ],
      records: {
        MHD: {
          fields: [
            { id: 'msgRef', type: 'N', max: 12 },
            {
              id: 'type',
              composite: [
                { id: 'code', type: 'AN', max: 6 },
                { id: 'version', type: 'N', max: 1 },
              ],
            },
          ],
        },
        [body]: { fields: fields.map((id) => ({ id, type: 'AN', max: 14 })) },
        MTR: { fields: [{ id: 'count', type: 'N', max: 10 }] },
      },
    }),
    'json',
  );
  return loadGrammar(`tradacoms/${messageType}@1`, grammarSource([doc])).compiled;
}

const HEADER = grammar('WIDHDR_1', 'WHH', ['fileRef']);
const DETAIL = grammar('WIDGET_1', 'WID', ['code', 'qty']);
const TRAILER = grammar('WIDTLR_1', 'WID', ['code', 'qty', 'total']);

const message = (type: string, rec: string, f: Node['f']): Node => {
  const [code, version] = type.split('_');
  return {
    rec: type,
    f: {},
    c: [
      { rec: 'MHD', f: { msgRef: '99', type: { code: code ?? '', version: version ?? '' } } },
      { rec, f },
      { rec: 'MTR', f: { count: '0' } },
    ],
  };
};

const STX: Node = {
  rec: 'STX',
  f: { STX01: { '01': 'ANA', '02': '1' }, STX02: { '01': 'FROM' }, STX03: { '01': 'TO' } },
};
const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

const file = [
  { tree: message('WIDHDR_1', 'WHH', { fileRef: 'F1' }), grammar: HEADER },
  { tree: message('WIDGET_1', 'WID', { code: 'A', qty: '1' }), grammar: DETAIL },
  { tree: message('WIDGET_1', 'WID', { code: 'B' }), grammar: DETAIL },
  { tree: message('WIDTLR_1', 'WID', { code: 'T', total: '2' }), grammar: TRAILER },
];

describe('WP-703b TRADACOMS transmission writer', () => {
  it('Q-895 WP-703b AC3 each message is written with its own grammar', () => {
    const written = writeTradacomsTransmission({ stx: STX }, file);
    expect(written.issues).toEqual([]);
    expect(text(written.bytes)).toBe(
      "STX=ANA:1+FROM+TO'" +
        "MHD=1+WIDHDR:1'WHH=F1'MTR=3'" +
        "MHD=2+WIDGET:1'WID=A+1'MTR=3'" +
        "MHD=3+WIDGET:1'WID=B'MTR=3'" +
        "MHD=4+WIDTLR:1'WID=T++2'MTR=3'" +
        "END=4'",
    );
  });

  it('Q-895 WP-703b AC3 a field the message grammar does not define is FIELD_INVALID with its path', () => {
    const wrong = [file[0], { ...file[3], grammar: DETAIL }] as typeof file;
    const { issues } = writeTradacomsTransmission({ stx: STX }, wrong);
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'FIELD_INVALID',
        recordId: 'WID',
        nodePath: 'WIDTLR_1[1]/WID[1]',
        field: 'total',
      }),
    ]);
  });

  it('Q-825 Q-887 WP-703b AC11 batches wrap every message once; MHD and END still count them all', () => {
    const twice = [...file, ...file];
    const written = text(writeTradacomsTransmission({ stx: STX, batches: true }, twice).bytes);
    const segments = written.split("'").filter((s) => s !== '');
    expect(segments[1]).toBe('BAT=');
    expect(segments.filter((s) => s === 'BAT=' || s === 'EOB=')).toHaveLength(2);
    expect(segments.slice(-2)).toEqual(['EOB=', 'END=8']);
    expect(segments.filter((s) => s.startsWith('MHD=')).map((s) => s.split('+')[0])).toEqual(
      ['1', '2', '3', '4', '5', '6', '7', '8'].map((n) => `MHD=${n}`),
    );
  });

  it('REQ-GRM-009 WP-703b each message is encoded in its own grammar charset', () => {
    const utf8 = grammar('WIDGET_1', 'WID', ['code'], 'UTF-8');
    const euro = { tree: message('WIDGET_1', 'WID', { code: '\u20ac' }), grammar: utf8 };
    const latin = { tree: message('WIDGET_1', 'WID', { code: '\u00e9' }), grammar: DETAIL };
    const { bytes, issues } = writeTradacomsTransmission({ stx: STX }, [latin, euro]);
    expect(issues).toEqual([]);
    const buffer = Buffer.from(bytes);
    expect(buffer.includes(iconv.encode('WID=\u00e9', 'latin1'))).toBe(true);
    expect(buffer.includes(Buffer.from('WID=\u20ac', 'utf8'))).toBe(true);
  });

  it('WP-703b a transmission needs a message', () => {
    expect(() => writeTradacomsTransmission({ stx: STX }, [])).toThrow(/needs a message/);
  });
});
