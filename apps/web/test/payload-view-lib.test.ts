// @vitest-environment happy-dom
// WP-842 payload viewer, pure module: decoding (AC6 to AC8), the formatters and their round trips
// (AC2 to AC4, AC9) and the capped read (AC6). happy-dom supplies DOMParser for the XML check.
import { readFileSync } from 'node:fs';
// node:url's URL: the happy-dom environment replaces the global one.
import { URL as NodeURL } from 'node:url';
import { tokenizeEdifact, tokenizeTradacoms, tokenizeX12 } from '@spur/edi-core';
import { describe, expect, it, vi } from 'vitest';
import { decodePayload, isBinary, pickCharset } from '../src/lib/payload-view/decode';
import { formatEdifact, formatTradacoms, formatX12 } from '../src/lib/payload-view/edi';
import {
  AS_RECEIVED,
  csvDelimiter,
  formatJson,
  formatPayload,
  MAX_TABLE_CELLS,
  MAX_TABLE_COLUMNS,
  parseCsv,
  type ViewKind,
  viewKind,
} from '../src/lib/payload-view/format';
import { MAX_INDENT_DEPTH, outputBudget, TOO_LARGE, work } from '../src/lib/payload-view/limits';
import { PAGE_BYTES, readCapped } from '../src/lib/payload-view/read';
import { formatXml } from '../src/lib/payload-view/xml';

const FIXTURES = new NodeURL('../src/lib/payload-view/__fixtures__/', import.meta.url);
const bytesOf = (name: string) => new Uint8Array(readFileSync(new NodeURL(name, FIXTURES)));
const textOf = (name: string) => {
  const decoded = decodePayload(bytesOf(name), false);
  if (decoded.binary) throw new Error(`${name} decoded as binary`);
  return decoded.text;
};
const formatted = (kind: ViewKind, text: string): string => {
  const result = formatPayload(kind, text);
  if (!result.ok || result.kind !== 'text')
    throw new Error(`format failed: ${JSON.stringify(result)}`);
  return result.text;
};
const enc = (text: string) => new TextEncoder().encode(text);

/**
 * The formatter loop steps `run` takes, counted through the limits seam. Counting, not timing,
 * proves the work is linear: a loaded CI runner changes the milliseconds, never the count.
 */
const stepsOf = <T>(run: () => T): { result: T; steps: number } => {
  work.steps = 0;
  const result = run();
  return { result, steps: work.steps };
};
/** Linear work: at most a few loop steps per input character (the formatters take 1 to 2). */
const linearBudget = (inputLength: number) => 4 * inputLength + 64;

/** A grammar with no structure: the tokenizers then yield every body segment with its elements. */
const bare = (editype: string) => ({
  grammar: 1 as const,
  editype,
  messageType: 'VIEW',
  version: 1,
  structure: [],
  records: {},
});

type Tokens = { records: unknown[]; issues: unknown[]; envelopes: number };
const TOKENIZE: Record<'edifact' | 'x12' | 'tradacoms', (text: string) => Tokens> = {
  edifact: (text) => {
    // biome-ignore lint/suspicious/noExplicitAny: a bare test grammar, not a compiled document
    const r = tokenizeEdifact(enc(text), { checksum: 'test', grammar: bare('edifact') as any });
    const records = [...r.records].map((t) => [t.id, t.fields]);
    return { records, issues: [...r.issues], envelopes: r.messages.length };
  },
  x12: (text) => {
    // biome-ignore lint/suspicious/noExplicitAny: a bare test grammar, not a compiled document
    const r = tokenizeX12(enc(text), bare('x12') as any);
    const records = [...r.records].map((t) => [t.id, t.fields]);
    return { records, issues: [...r.issues], envelopes: r.interchanges.length };
  },
  tradacoms: (text) => {
    // biome-ignore lint/suspicious/noExplicitAny: a bare test grammar, not a compiled document
    const r = tokenizeTradacoms(enc(text), bare('tradacoms') as any);
    const records = [...r.records].map((t) => [t.id, t.fields]);
    return { records, issues: [...r.issues], envelopes: r.records ? 1 : 0 };
  },
};

describe('WP-842 AC2 EDI formatting is whitespace only and round-trips through edi-core', () => {
  const CASES = [
    { file: 'orders-una-release.edi', kind: 'edifact', join: '' },
    { file: 'orders-no-una.edi', kind: 'edifact', join: '' },
    { file: 'orders-unoc-latin1.edi', kind: 'edifact', join: '' },
    { file: 'po-850-tilde.x12', kind: 'x12', join: '' },
    { file: 'po-850-newline.x12', kind: 'x12', join: '\n' },
    { file: 'ordhdr.tradacoms', kind: 'tradacoms', join: '' },
  ] as const;

  it.each(CASES)(
    'REQ-WEB-017 AC2 $file: removing the inserted whitespace gives the raw text',
    ({ file, kind, join }) => {
      const raw = textOf(file);
      const out = formatted(kind, raw);
      const lines = out.split('\n');
      expect(lines.length).toBeGreaterThan(4);
      const joined = lines.map((line) => line.trimStart()).join(join);
      // Line breaks the sender put between segments are replaced, so compare without them.
      const between = join === '\n' ? raw.trimStart() : raw.trim().replace(/\r?\n/g, '');
      expect(joined).toBe(between);
    },
  );

  it.each(CASES)(
    'REQ-WEB-017 AC2 $file: edi-core reads the same segments and elements',
    ({ file, kind }) => {
      const raw = textOf(file);
      const before = TOKENIZE[kind](raw);
      // Q-1004: edi-core reads leading spaces as part of a segment, so the inserted
      // indentation is removed; the inserted line breaks stay, and edi-core must skip them.
      const unindented = formatted(kind, raw)
        .split('\n')
        .map((line) => line.trimStart())
        .join('\n');
      const after = TOKENIZE[kind](unindented);
      expect(before.records.length).toBeGreaterThan(0);
      expect(after.records).toEqual(before.records);
      // Byte offsets move with the removed line breaks; the issues themselves must not change.
      const what = (issues: unknown[]) =>
        (issues as { code: string; message: string; segment?: number }[]).map(
          ({ code, message, segment }) => ({ code, message, segment }),
        );
      expect(what(after.issues)).toEqual(what(before.issues));
      expect(after.envelopes).toBe(before.envelopes);
    },
  );

  it('REQ-WEB-017 AC2 EDIFACT honours UNA separators and its release character', () => {
    expect(formatted('edifact', textOf('orders-una-release.edi'))).toBe(
      [
        "UNA|*.! '",
        "UNB*UNOA|3*SENDER01*RECEIVER01*261229|1200*REF0001'",
        "  UNH*1*ORDERS|D|96A|UN'",
        "    BGM*220*PO!'4711!*A*9'",
        "    DTM*137|20261229|102'",
        "    FTX*AAI***Price 10!|20 each'",
        "    NAD*BY*5412345000013**ACME!*BUYER'",
        "    LIN*1**4000862141404|EN'",
        "    QTY*21|48'",
        "  UNT*8*1'",
        "UNZ*1*REF0001'",
      ].join('\n'),
    );
  });

  it('REQ-WEB-017 AC1 EDIFACT indents groups and messages one level per envelope', () => {
    const out = formatted('edifact', textOf('orders-no-una.edi')).split('\n');
    expect(out.slice(0, 5)).toEqual([
      "UNB+UNOA:2+SENDER02+RECEIVER02+261229:1300+REF0002'",
      "  UNG+ORDERS+SENDER02+RECEIVER02+261229:1300+GRP1+UN+D:96A'",
      "    UNH+1+ORDERS:D:96A:UN'",
      "      BGM+220+PO?+0815+9'",
      "      DTM+137:20261229:102'",
    ]);
    expect(out.at(-2)).toBe("  UNE+2+GRP1'");
    expect(out.at(-1)).toBe("UNZ+1+REF0002'");
  });

  it('REQ-WEB-017 AC2 X12 reads separators from ISA and indents ISA, GS, ST and the body', () => {
    expect(formatted('x12', textOf('po-850-newline.x12')).split('\n').slice(1, 5)).toEqual([
      '  GS*PO*SENDER03*RECEIVER03*20261229*1400*4*X*004010',
      '    ST*850*0002',
      '      BEG*00*SA*PO-4712**20261229',
      '      PO1*1*12*EA*3.50**BP*ITEM>B',
    ]);
    const crlf = textOf('po-850-tilde.x12').replaceAll('~', '~\r\n');
    expect(formatted('x12', crlf)).toBe(formatted('x12', textOf('po-850-tilde.x12')));
    // A CR terminator stays a CR; only an LF is inserted after it.
    const cr = textOf('po-850-newline.x12').replaceAll('\n', '\r');
    const out = formatted('x12', cr);
    expect(out.split('\r\n')[1]).toBe('  GS*PO*SENDER03*RECEIVER03*20261229*1400*4*X*004010');
    expect(out.replace(/\r\n */g, '\r')).toBe(cr);
    expect(TOKENIZE.x12(out.replace(/\r\n */g, '\r\n')).records).toEqual(TOKENIZE.x12(cr).records);
  });

  it('REQ-WEB-017 AC2 TRADACOMS indents MHD..MTR and keeps released quotes', () => {
    expect(formatted('tradacoms', textOf('ordhdr.tradacoms')).split('\n')).toEqual([
      "STX=ANA:1+5000000000000:SENDER04+5010000000000:RECEIVER04+261229:150000+REF04++ORDHDR'",
      "  MHD=1+ORDHDR:9'",
      "    TYP=0430+NEW-ORDERS'",
      "    SDT=5000000000000:SUPPLIER?'S+ACME'",
      "  MTR=4'",
      "END=1'",
    ]);
  });

  it('REQ-WEB-017 a space in the UNA release position means no release character', () => {
    const out = formatted('edifact', "UNA:+.  'UNB+UNOA:3+S+R+261229:1200+1'FTX+a?'UNZ+1+1'");
    expect(out.split('\n')).toContain("  FTX+a?'");
  });

  it.each([
    [
      'edifact',
      (n: number) =>
        `UNB+UNOA:3+S+R'UNH+1+X'${"LIN+1++4000862141404:EN'QTY+21:48'".repeat(n)}UNT+2+1'UNZ+1+1'`,
    ],
    [
      'x12',
      (n: number) =>
        `ISA*00*          *00*          *ZZ*SENDER         *ZZ*RECEIVER       *261229*1400*U*00401*000000001*0*P*>~${'PO1*1*48*EA~'.repeat(n)}IEA*1*000000001~`,
    ],
    [
      'tradacoms',
      (n: number) => `STX=ANA:1'MHD=1+ORDHDR:9'${"OLD=1+4000862141404'".repeat(n)}END=1'`,
    ],
    [
      'json',
      (n: number) => `{"lines":[${Array(n).fill('{"sku":"4000862141404","qty":48}').join(',')}]}`,
    ],
    [
      'xml',
      (n: number) =>
        `<order>${'<line><sku a="x>y">4000862141404</sku><qty/></line>'.repeat(n)}</order>`,
    ],
    ['csv', (n: number) => 'sku,qty\n'.repeat(n)],
  ] as const)(
    'REQ-WEB-017 %s formatting grows linearly: 4 times the input takes 4 times the steps',
    (kind, make) => {
      // Steps, not milliseconds: linear work gives a ratio of 4, quadratic work 16.
      const small = stepsOf(() => formatPayload(kind, make(2000)));
      const large = stepsOf(() => formatPayload(kind, make(8000)));
      expect(small.result.ok && large.result.ok).toBe(true);
      expect(large.steps / small.steps).toBeLessThan(4.5);
      expect(large.steps).toBeLessThanOrEqual(linearBudget(make(8000).length));
    },
  );
});

describe('WP-842 hostile nesting and size bounds', () => {
  /**
   * Bounded work, proven by counting loop steps against the input length. The clock stays only as
   * a catastrophe guard for work the counter cannot see (a quadratic built-in such as a join per
   * push): 30 s is far above any loaded runner's milliseconds, and far below the minutes such a bug
   * takes on these inputs. An unbounded formatter fails the step and output checks too.
   */
  const quick = <T>(inputLength: number, run: () => T): T => {
    const start = performance.now();
    const { result, steps } = stepsOf(run);
    expect(steps).toBeLessThanOrEqual(linearBudget(inputLength));
    expect(performance.now() - start).toBeLessThan(30_000);
    return result;
  };
  const lengthOf = (r: { ok: boolean; text?: string }) => (r.ok ? (r.text?.length ?? 0) : 0);

  it('REQ-SEC-004 indentation stops growing at 32 levels', () => {
    const deep = `${'['.repeat(40)}1${']'.repeat(40)}`;
    const out = formatted('json', deep);
    const widest = Math.max(...out.split('\n').map((l) => l.length - l.trimStart().length));
    expect(widest).toBe(2 * MAX_INDENT_DEPTH);
    expect(JSON.parse(out)).toEqual(JSON.parse(deep));
    const xml = `${'<a>'.repeat(40)}<b/>${'</a>'.repeat(40)}`;
    const xmlOut = formatted('xml', xml);
    expect(Math.max(...xmlOut.split('\n').map((l) => l.length - l.trimStart().length))).toBe(64);
  });

  it.each([
    ['JSON 16,000 levels (32 KB)', 'json', `${'['.repeat(16000)}${']'.repeat(16000)}`],
    ['XML 16,000 levels (112 KB)', 'xml', `${'<abc>'.repeat(16000)}<d/>${'</abc>'.repeat(16000)}`],
    ['JSON 1 MiB levels (2 MiB)', 'json', `${'['.repeat(1 << 20)}${']'.repeat(1 << 20)}`],
    ['EDIFACT of bare terminators', 'edifact', `UNB+UNOA:3+S+R'${"'".repeat(1 << 19)}`],
  ] as const)(
    'REQ-SEC-004 %s does linear work with bounded output or a reason',
    (_name, kind, text) => {
      const result = quick(text.length, () => formatPayload(kind, text));
      if (result.ok) {
        expect(result.kind === 'text' ? result.text.length : 0).toBeLessThanOrEqual(
          outputBudget(text.length),
        );
      } else {
        expect(result.reason).toMatch(/too large|not valid JSON/);
      }
      expect(lengthOf(quick(text.length, () => formatXml(text)))).toBeLessThanOrEqual(
        outputBudget(text.length),
      );
    },
    // The 30 s guard, not the default test timeout, decides.
    60_000,
  );

  it('REQ-SEC-004 output past the budget fails with a reason instead of growing', () => {
    // Each 2-character [] pair in a deep array costs a line of 64 spaces of indentation.
    const text = `${'['.repeat(40)}${'[1],'.repeat(20000)}[1]${']'.repeat(40)}`;
    expect(formatPayload('json', text)).toEqual({ ok: false, reason: TOO_LARGE });
    expect(formatted('json', '[[1],[2]]')).toContain('[\n    1\n  ]');
  });

  it('REQ-SEC-004 a CSV wider than 200 columns is shown as received', () => {
    const result = quick(PAGE_BYTES, () => formatPayload('csv', ','.repeat(PAGE_BYTES)));
    expect(result).toEqual({
      ok: false,
      reason: 'This CSV has 262,145 columns, more than a table shows, so it is shown as received',
    });
    expect(formatPayload('csv', `${','.repeat(MAX_TABLE_COLUMNS - 1)}\n`).ok).toBe(true);
  });

  it('REQ-SEC-004 a wide CSV shows fewer rows so the table stays within its cell budget', () => {
    const row = Array.from({ length: 150 }, (_, i) => `c${i}`).join(',');
    const result = formatPayload('csv', Array.from({ length: 1000 }, () => row).join('\n'));
    expect(result).toMatchObject({ ok: true, kind: 'table', totalRows: 1000 });
    const rows = result.ok && result.kind === 'table' ? result.rows : [];
    expect(rows).toHaveLength(Math.floor(MAX_TABLE_CELLS / 150));
  });
});

describe('WP-842 AC3 JSON and XML round trips', () => {
  it('REQ-WEB-017 AC3 formatted JSON parses to the same value and keeps number literals', () => {
    const raw = textOf('order-json.txt');
    const out = formatted('json', raw);
    expect(JSON.parse(out)).toEqual(JSON.parse(raw));
    expect(out).toContain('"total": 12345678901234567890.10');
    expect(out).toContain('"meta": {}');
    expect(out).toContain('"tags": []');
    expect(out.split('\n')[1]).toBe('  "orderNumber": "PO-4711",');
    expect(out).toContain('"note": "Größe \\"L\\""');
  });

  type Tree = { name: string; attrs: string[]; children: (Tree | string)[] };
  const treeOf = (el: Element): Tree => ({
    name: el.nodeName,
    attrs: [...el.attributes].map((a) => `${a.name}=${a.value}`).sort(),
    children: [...el.childNodes].flatMap((n): (Tree | string)[] => {
      if (n.nodeType === 1) return [treeOf(n as Element)];
      if (n.nodeType === 3 || n.nodeType === 4) {
        const text = n.textContent ?? '';
        return text.trim() === '' ? [] : [text];
      }
      return [];
    }),
  });
  const parse = (xml: string) => {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (!doc.documentElement || doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error('not well-formed');
    }
    return treeOf(doc.documentElement);
  };

  it('REQ-WEB-017 AC3 formatted XML has the same elements, attributes and text', () => {
    const raw = textOf('order.xml');
    const out = formatted('xml', raw);
    expect(parse(out)).toEqual(parse(raw));
    expect(out.split('\n')).toEqual([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<order id="PO-4711" note="a &gt; b">',
      '  <buyer>ACME &amp; Sons</buyer>',
      '  <lines>',
      '    <line sku="A" qty="48"/>',
      '    <line sku="B" qty="12">',
      '      <note>fragile &lt;glass&gt;</note>',
      '    </line>',
      '  </lines>',
      '  <!-- end -->',
      '  <total>12.30</total>',
      '</order>',
    ]);
  });

  it('REQ-WEB-017 CDATA is kept as received, inline when it is the only child', () => {
    expect(formatXml('<a><b><![CDATA[x <y>]]></b><c/></a>')).toEqual({
      ok: true,
      text: '<a>\n  <b><![CDATA[x <y>]]></b>\n  <c/>\n</a>',
    });
  });

  it('REQ-WEB-017 mixed content is kept exactly as received, with no indentation inserted', () => {
    const mixed = '<doc><p>Hello <b>big</b>\n  world</p><q>x</q></doc>';
    expect(formatXml(mixed)).toEqual({
      ok: true,
      text: '<doc>\n  <p>Hello <b>big</b>\n  world</p>\n  <q>x</q>\n</doc>',
    });
    expect(formatXml('<a>t<b/></a>')).toEqual({ ok: true, text: '<a>t<b/></a>' });
  });

  it('REQ-WEB-017 XML attribute values may hold > and empty elements stay on one line', () => {
    expect(formatXml('<a x="1>2"><b></b></a>')).toEqual({
      ok: true,
      text: '<a x="1>2">\n  <b></b>\n</a>',
    });
  });

  it.each([
    ['<a><b></a>', 'The closing tag a does not match'],
    ['<a><!-- open', 'The XML is incomplete or malformed'],
    ['<a><b>', 'The XML is incomplete or malformed'],
    ['<a x="1>', 'The XML is incomplete or malformed'],
    ['<a><![CDATA[x</a>', 'The XML is incomplete or malformed'],
    ['<?xml version="1.0"', 'The XML is incomplete or malformed'],
    ['<a></ >', 'The XML is incomplete or malformed'],
  ])('REQ-WEB-017 AC9 malformed XML %s is not formatted: %s', (xml, reason) => {
    expect(formatXml(xml)).toEqual({ ok: false, reason });
  });
});

describe('WP-842 AC4 XML safety', () => {
  it.each(['billion-laughs.xml', 'external-entity.xml'])(
    'REQ-SEC-004 AC4 %s is refused, nothing expanded, and the raw view still works',
    (file) => {
      const raw = textOf(file);
      // Refused before any tokenizing: not one formatter step runs, so nothing can expand.
      const { result, steps } = stepsOf(() => formatPayload('xml', raw));
      expect(steps).toBe(0);
      expect(result).toEqual({ ok: false, reason: 'DTDs are not formatted' });
      // Raw is the decoded file, unchanged: no entity was expanded.
      expect(raw).toBe(readFileSync(new NodeURL(file, FIXTURES), 'utf8'));
      expect(raw).not.toContain('lollol');
      expect(raw).not.toContain('root:');
    },
  );

  it('REQ-SEC-004 AC4 a lower-case or ENTITY-only declaration is refused too', () => {
    expect(formatXml('<!doctype a><a/>').ok).toBe(false);
    expect(formatXml('<a><!ENTITY x "y"></a>').ok).toBe(false);
  });
});

describe('WP-842 AC6 to AC8 decoding', () => {
  it('REQ-WEB-017 AC7 a latin1 UNOC interchange shows é and ß', () => {
    const decoded = decodePayload(bytesOf('orders-unoc-latin1.edi'), false);
    expect(decoded).toMatchObject({ binary: false, charset: 'iso-8859-1' });
    expect(decoded.binary ? '' : decoded.text).toContain("NAD+BY+++Café Straße'");
  });

  it('REQ-WEB-017 AC7 a UTF-8 BOM is not shown', () => {
    const decoded = decodePayload(bytesOf('order-json.txt'), false);
    expect(decoded.binary ? '' : decoded.text.charAt(0)).toBe('{');
    expect(decoded.binary ? '' : decoded.text).toContain('Größe');
  });

  it('REQ-WEB-017 AC6 a UTF-8 character cut at the cap is held back, not shown as U+FFFD', () => {
    const full = enc(`${'a'.repeat(PAGE_BYTES - 1)}é and more`);
    const cut = full.subarray(0, PAGE_BYTES);
    const decoded = decodePayload(cut, true);
    expect(decoded.binary ? '' : decoded.text).toBe('a'.repeat(PAGE_BYTES - 1));
    const whole = decodePayload(full, false);
    expect(whole.binary ? '' : whole.text.endsWith('é and more')).toBe(true);
  });

  it('REQ-WEB-017 AC8 an xlsx workbook is binary', () => {
    const xlsx = new Uint8Array(
      readFileSync(
        new NodeURL(
          '../../../packages/grammar-packs/golden/xlsx/dates/expected-output.xlsx',
          import.meta.url,
        ),
      ),
    );
    expect(isBinary(xlsx)).toBe(true);
    expect(decodePayload(xlsx, false)).toEqual({ binary: true });
  });

  it('REQ-WEB-017 NUL bytes mean binary, but UTF-16 with a BOM is text', () => {
    expect(isBinary(new Uint8Array([0x41, 0x00, 0x42]))).toBe(true);
    const utf16 = new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]);
    expect(isBinary(utf16)).toBe(false);
    expect(decodePayload(utf16, false)).toEqual({ binary: false, text: 'AB', charset: 'utf-16le' });
    expect(pickCharset(new Uint8Array([0xfe, 0xff, 0x00, 0x41]))).toBe('utf-16be');
  });

  it('REQ-WEB-017 the XML declaration names the charset; unknown names fall back to UTF-8', () => {
    const latin = new Uint8Array([
      ...enc('<?xml version="1.0" encoding="ISO-8859-1"?><a>'),
      0xe9,
      ...enc('</a>'),
    ]);
    expect(decodePayload(latin, false)).toMatchObject({
      text: '<?xml version="1.0" encoding="ISO-8859-1"?><a>é</a>',
    });
    expect(pickCharset(enc('<?xml version="1.0" encoding="x-unknown-9"?><a/>'))).toBeUndefined();
  });

  it('REQ-WEB-017 latin1 maps every byte to its code point, as edi-core does, not windows-1252', () => {
    const bytes = new Uint8Array([...enc("UNB+UNOC:3+S+R'FTX+"), 0x80, 0x9f, 0xa4, 0x27]);
    const decoded = decodePayload(bytes, false);
    expect(decoded.binary ? '' : decoded.text.slice(-4)).toBe("\u0080\u009f\u00a4'");
    const plain = decodePayload(new Uint8Array([0x61, 0x80, 0xff]), false);
    expect(plain).toEqual({ binary: false, text: 'a\u0080\u00ff', charset: 'iso-8859-1' });
  });

  it('REQ-WEB-017 invalid UTF-8 without a declared charset is read as latin1', () => {
    const decoded = decodePayload(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), false);
    expect(decoded).toEqual({ binary: false, text: 'café', charset: 'iso-8859-1' });
  });

  it('REQ-WEB-017 the UNB syntax id is read after a UNA with other separators', () => {
    expect(pickCharset(enc("UNA|*.? 'UNB*UNOD|3*S*R'"))).toBe('iso-8859-2');
    expect(pickCharset(enc("UNB+UNOW:4+S+R'"))).toBe('utf-8');
    expect(pickCharset(enc("UNB+UNOX:4+S+R'"))).toBeUndefined();
    expect(pickCharset(enc("UNB+UNOCX+S+R'"))).toBeUndefined();
  });
});

describe('WP-842 AC6 the capped read', () => {
  const MiB = 1024 * 1024;
  const CHUNK = 64 * 1024;

  function streamed(size: number, headers: Record<string, string> = {}) {
    let sent = 0;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= size) {
          controller.close();
          return;
        }
        const n = Math.min(CHUNK, size - sent);
        controller.enqueue(new Uint8Array(n).fill(0x41));
        sent += n;
      },
      cancel,
    });
    return { response: new Response(body, { headers }), cancel, sent: () => sent };
  }

  it('REQ-WEB-017 AC6 a 1 MiB payload is read up to 256 KiB plus one chunk, then cancelled', async () => {
    const s = streamed(MiB, { 'content-length': String(MiB) });
    const read = await readCapped(s.response, PAGE_BYTES);
    expect(read.bytes.byteLength).toBe(PAGE_BYTES);
    expect(read.truncated).toBe(true);
    expect(read.totalBytes).toBe(1_048_576);
    expect(s.cancel).toHaveBeenCalled();
    expect(s.sent()).toBeLessThanOrEqual(PAGE_BYTES + 2 * CHUNK);
  });

  it('REQ-WEB-017 AC6 Load more reads the next 256 KiB', async () => {
    const read = await readCapped(streamed(MiB).response, 2 * PAGE_BYTES);
    expect(read.bytes.byteLength).toBe(2 * PAGE_BYTES);
    expect(read.totalBytes).toBeNull();
  });

  it('REQ-WEB-017 a payload of exactly the cap is not truncated', async () => {
    const read = await readCapped(streamed(PAGE_BYTES).response, PAGE_BYTES);
    expect(read).toMatchObject({ truncated: false });
    expect(read.bytes.byteLength).toBe(PAGE_BYTES);
  });

  it('REQ-WEB-017 an error status throws and an empty body reads as nothing', async () => {
    await expect(readCapped(new Response('no', { status: 403 }), PAGE_BYTES)).rejects.toThrow(
      'The payload store answered HTTP 403',
    );
    expect(await readCapped(new Response(null), PAGE_BYTES)).toEqual({
      bytes: new Uint8Array(0),
      truncated: false,
      totalBytes: null,
    });
  });
});

describe('WP-842 AC9 unknown or invalid input', () => {
  it('REQ-WEB-017 AC9 invalid JSON shows a reason', () => {
    expect(formatPayload('json', '{"a": ')).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^This is not valid JSON/),
    });
  });

  it('REQ-WEB-017 AC9 a truncated ISA shows a reason', () => {
    expect(formatX12('ISA*00*    ')).toEqual({
      ok: false,
      reason: 'The ISA segment is incomplete',
    });
    expect(formatX12('GS*PO~')).toEqual({
      ok: false,
      reason: 'An X12 interchange starts with ISA',
    });
    expect(formatX12(`ISA*00${'x'.repeat(110)}`)).toEqual({
      ok: false,
      reason: 'The ISA segment is not 106 characters long',
    });
  });

  it('REQ-WEB-017 AC9 plain text with an unknown editype is shown as received', () => {
    expect(viewKind('RAW', 'hello world')).toBe('text');
    expect(formatPayload('text', 'hello world')).toEqual({ ok: false, reason: AS_RECEIVED });
    expect(viewKind('FIXED', '{"a":1}')).toBe('text');
    expect(viewKind('IDOC', 'EDI_DC40')).toBe('text');
  });

  it('REQ-WEB-017 AC9 EDIFACT and TRADACOMS without terminators show a reason', () => {
    expect(formatEdifact('UNB+UNOA')).toEqual({
      ok: false,
      reason: 'No EDIFACT segment terminator was found',
    });
    expect(formatEdifact('UNA:+')).toEqual({
      ok: false,
      reason: 'The UNA service string advice is incomplete',
    });
    expect(formatTradacoms('STX=ANA')).toEqual({
      ok: false,
      reason: 'No TRADACOMS segment terminator was found',
    });
  });

  it('REQ-WEB-017 AC9 no formatter throws on arbitrary input', () => {
    const kinds: ViewKind[] = ['edifact', 'x12', 'tradacoms', 'json', 'xml', 'csv', 'text'];
    const alphabet = `UNAISX<>/!?'"+:*~=,;{}[]&\n\r \t\\aZ09é`;
    let seed = 42;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed;
    };
    for (let i = 0; i < 300; i++) {
      const length = next() % 200;
      const text = Array.from({ length }, () => alphabet.charAt(next() % alphabet.length)).join('');
      for (const kind of kinds) expect(() => formatPayload(kind, text)).not.toThrow();
    }
  });

  it('REQ-WEB-017 an unterminated last EDI segment is kept as the last line', () => {
    expect(formatted('edifact', "UNB+UNOA:3+S+R'UNH+1+X'BGM+2").split('\n').at(-1)).toBe(
      '    BGM+2',
    );
  });
});

describe('WP-842 formatter choice and CSV', () => {
  it.each([
    ["  UNA:+.? '", 'edifact'],
    ["UNB+UNOA:3+S+R'", 'edifact'],
    ['ISA*00*', 'x12'],
    ["STX=ANA:1'", 'tradacoms'],
    ['{"a":1}', 'json'],
    ['[1]', 'json'],
    ['<a/>', 'xml'],
    ['plain', 'text'],
  ])('REQ-WEB-017 sniffs %j as %s when the editype is unknown', (text, kind) => {
    expect(viewKind(null, text)).toBe(kind);
  });

  it('REQ-WEB-017 CSV is a table with quoted delimiters, quotes and line breaks', () => {
    const result = formatPayload('csv', textOf('orders.csv'));
    expect(result).toEqual({
      ok: true,
      kind: 'table',
      rows: [
        ['sku', 'description', 'qty'],
        ['A', 'Widget, large', '48'],
        ['B', 'Say "hello"', '12'],
        ['C', 'Two\nlines', '1'],
      ],
      totalRows: 4,
    });
  });

  it('REQ-WEB-017 the CSV delimiter is sniffed from the first line', () => {
    expect(csvDelimiter('a;b;c\n1;2;3')).toBe(';');
    expect(csvDelimiter('a\tb\n')).toBe('\t');
    expect(csvDelimiter('"a;b",c\n')).toBe(',');
    expect(csvDelimiter('single')).toBe(',');
    expect(parseCsv('a|b\nc|d')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('REQ-WEB-017 JSON with nested empty containers and whitespace is re-indented', () => {
    expect(formatJson(' { "a" : [ ] , "b" : { "c" : [ 1 , { } ] } } ')).toEqual({
      ok: true,
      text: '{\n  "a": [],\n  "b": {\n    "c": [\n      1,\n      {}\n    ]\n  }\n}',
    });
  });
});
