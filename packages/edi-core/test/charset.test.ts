import { SpurError } from '@spur/domain';
import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import { readingCharset } from '../src/charset/byte-order.ts';
import {
  CHARSET_TABLE,
  decode,
  detectBom,
  detectXmlEncoding,
  EDIFACT_SYNTAX_IDS,
  encode,
  encodeOrThrow,
  findUnencodable,
  leadingBomIssue,
  resolveCharset,
  UNOA_REPERTOIRE,
  UNOB_REPERTOIRE,
  X12_BASIC_REPERTOIRE,
  X12_CHARSETS,
  X12_EXTENDED_REPERTOIRE,
} from '../src/index.ts';

const bytes = (...b: number[]) => Uint8Array.from(b);
const ascii = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));

/** Every printable character a single-byte encoding defines (0x20 to 0x7E and 0xA0 to 0xFF). */
function singleByteRepertoire(encoding: string): string {
  let out = '';
  for (let b = 0x20; b <= 0xff; b++) {
    if (b > 0x7e && b < 0xa0) continue;
    const char = iconv.decode(Uint8Array.of(b) as Parameters<typeof iconv.decode>[0], encoding);
    if (char !== '\uFFFD') out += char;
  }
  return out;
}

const UNICODE_SAMPLE = `${singleByteRepertoire('iso-8859-1')}ŁŐŠΩμέЖжשאلإ中文한국어😀𝄞`;

const REPERTOIRES: Record<string, string> = {
  UNOA: [...UNOA_REPERTOIRE].join(''),
  UNOB: [...UNOB_REPERTOIRE].join(''),
  UNOC: singleByteRepertoire('iso-8859-1'),
  UNOD: singleByteRepertoire('iso-8859-2'),
  UNOE: singleByteRepertoire('iso-8859-5'),
  UNOF: singleByteRepertoire('iso-8859-7'),
  UNOG: singleByteRepertoire('iso-8859-3'),
  UNOH: singleByteRepertoire('iso-8859-4'),
  UNOI: singleByteRepertoire('iso-8859-6'),
  UNOJ: singleByteRepertoire('iso-8859-8'),
  UNOK: singleByteRepertoire('iso-8859-9'),
  UNOW: UNICODE_SAMPLE,
  UNOY: UNICODE_SAMPLE,
  'X12-BASIC': [...X12_BASIC_REPERTOIRE].join(''),
  'X12-EXTENDED': [...X12_EXTENDED_REPERTOIRE].join(''),
};

describe('charsets round trip (WP-103 AC1)', () => {
  it('REQ-GRM-009 the table lists every syntax identifier UNOA to UNOY and both X12 sets', () => {
    expect(Object.keys(CHARSET_TABLE)).toEqual([...EDIFACT_SYNTAX_IDS, ...X12_CHARSETS]);
  });

  const supported = [...EDIFACT_SYNTAX_IDS, ...X12_CHARSETS].filter((id) => id !== 'UNOX');
  it.each(supported)(
    'REQ-GRM-009 %s round-trips its repertoire through encode and decode',
    (id) => {
      const text = REPERTOIRES[id] as string;
      expect(text.length).toBeGreaterThan(36);
      const result = encode(text, id);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      expect(decode(result.bytes, id)).toBe(text);
    },
  );

  it('REQ-GRM-009 single-byte charsets write one byte per character', () => {
    expect(encodeOrThrow('ÄÖÜ', 'UNOC')).toEqual(bytes(0xc4, 0xd6, 0xdc));
    expect(encodeOrThrow('Ж', 'UNOE')).toEqual(bytes(0xb6));
  });

  it('REQ-GRM-009 UNOY is written as UCS-4 big-endian (SPEC-Q-115)', () => {
    expect(encodeOrThrow('A😀', 'UNOY')).toEqual(bytes(0, 0, 0, 0x41, 0, 1, 0xf6, 0));
  });

  it('REQ-GRM-009 U+FEFF in text is encodable in Unicode charsets and is not taken for a BOM', () => {
    // Regression: the encodability probe stripped U+FEFF as a BOM and reported it unencodable.
    expect(findUnencodable('a\uFEFFb', 'UTF-8')).toEqual([]);
    expect(findUnencodable('\uFEFF', 'UNOY')).toEqual([]);
    expect(findUnencodable('\uFEFF', 'UTF-16')).toEqual([]);
    expect(encodeOrThrow('\uFEFF', 'UTF-8')).toEqual(bytes(0xef, 0xbb, 0xbf));
    expect(findUnencodable('\uFEFF', 'UNOC')).toMatchObject([{ codePoint: 'U+FEFF' }]);
  });

  it('REQ-GRM-009 a leading U+FEFF is flagged only where it would read back as a BOM (SPEC-Q-209)', () => {
    for (const id of ['UTF-8', 'UTF-16LE', 'UTF-16BE', 'UTF-16']) {
      expect(leadingBomIssue('\uFEFFA', id)).toMatchObject({ code: 'FIELD_INVALID', position: 0 });
    }
    expect(leadingBomIssue('\uFEFFA')).toMatchObject({ charset: 'UTF-8' });
    expect(leadingBomIssue('A\uFEFF', 'UTF-8')).toBeUndefined();
    // UCS-4 big-endian 00 00 FE FF is not taken for a BOM by our readers.
    expect(leadingBomIssue('\uFEFFA', 'UNOY')).toBeUndefined();
  });

  it('REQ-GRM-009 UNOX is refused until ISO 2022 support is decided (SPEC-Q-114)', () => {
    expect(() => encode('A', 'UNOX')).toThrow(SpurError);
    expect(() => resolveCharset('UNOX')).toThrow(/not supported/);
  });

  it('REQ-GRM-009 identifiers are case-insensitive and encoding names resolve through iconv-lite', () => {
    expect(resolveCharset('unoc')).toEqual({ id: 'UNOC', encoding: 'iso-8859-1' });
    expect(resolveCharset(' ISO-8859-15 ')).toEqual({ id: 'ISO-8859-15', encoding: 'iso-8859-15' });
    const cs = resolveCharset('UNOA');
    expect(resolveCharset(cs)).toBe(cs);
  });

  it('REQ-GRM-009 an unknown charset is GRAMMAR_INVALID', () => {
    expect(() => resolveCharset('UNOZ')).toThrow(
      expect.objectContaining({ code: 'GRAMMAR_INVALID' }),
    );
    expect(() => resolveCharset('')).toThrow(expect.objectContaining({ code: 'GRAMMAR_INVALID' }));
  });
});

describe('characters outside the charset (WP-103 AC2)', () => {
  it('REQ-GRM-009 a lower-case letter in UNOA is FIELD_INVALID with its position', () => {
    const result = encode('ORDERS+a', 'UNOA');
    expect(result).toEqual({
      ok: false,
      issues: [
        {
          code: 'FIELD_INVALID',
          message: 'Character U+0061 at position 7 is outside charset UNOA',
          position: 7,
          character: 'a',
          codePoint: 'U+0061',
          charset: 'UNOA',
        },
      ],
    });
  });

  it('REQ-GRM-009 a non-Latin character in UNOC is FIELD_INVALID with its position', () => {
    const result = encode('Müller Ω', 'UNOC');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toMatchObject([
      { code: 'FIELD_INVALID', position: 7, codePoint: 'U+03A9' },
    ]);
  });

  it('REQ-GRM-009 positions count UTF-16 units and every bad character is reported', () => {
    const issues = findUnencodable('😀aé', 'UNOA');
    expect(issues.map((i) => [i.position, i.codePoint])).toEqual([
      [0, 'U+1F600'],
      [2, 'U+0061'],
      [3, 'U+00E9'],
    ]);
  });

  it('REQ-GRM-009 UNOB accepts lower case; X12 basic rejects it and X12 extended accepts it', () => {
    expect(findUnencodable('abc', 'UNOB')).toEqual([]);
    expect(findUnencodable('abc', 'X12-BASIC')).toHaveLength(3);
    expect(findUnencodable('abc~', 'X12-EXTENDED')).toEqual([]);
  });

  it('REQ-GRM-009 a lone surrogate cannot be written even in UTF-8', () => {
    expect(findUnencodable('a\uD800', 'UNOW')).toMatchObject([
      { position: 1, codePoint: 'U+D800' },
    ]);
  });

  it('REQ-GRM-009 allow adds characters such as a segment suffix to a restricted repertoire', () => {
    expect(encode("UNH+1'\r\n", 'UNOA').ok).toBe(false);
    expect(encodeOrThrow("UNH+1'\r\n", 'UNOA', { allow: '\r\n' })).toEqual(ascii("UNH+1'\r\n"));
    // allow never makes an unencodable character writable.
    expect(findUnencodable('é', 'UNOA', { allow: 'é' })).toHaveLength(1);
  });

  it('REQ-GRM-009 encodeOrThrow throws FIELD_INVALID with the position', () => {
    expect(() => encodeOrThrow('AbC', 'UNOA')).toThrow(
      expect.objectContaining({
        code: 'FIELD_INVALID',
        details: { position: 1, codePoint: 'U+0062', charset: 'UNOA' },
      }),
    );
  });
});

describe('byte order marks and the UTF-8 default (WP-103 AC3)', () => {
  it('REQ-GRM-009 a UTF-8 BOM is detected and stripped', () => {
    expect(detectBom(bytes(0xef, 0xbb, 0xbf, 0x41))).toEqual({ bom: 'utf-8', length: 3 });
    expect(decode(bytes(0xef, 0xbb, 0xbf, 0xc3, 0xa9))).toBe('é');
  });

  it('REQ-GRM-009 UTF-16 LE and BE BOMs are detected and stripped, and decide the encoding', () => {
    expect(decode(bytes(0xff, 0xfe, 0x41, 0x00, 0xe9, 0x00), 'UNOC')).toBe('Aé');
    expect(decode(bytes(0xfe, 0xff, 0x00, 0x41, 0x00, 0xe9))).toBe('Aé');
    expect(detectBom(bytes(0xfe, 0xff))).toEqual({ bom: 'utf-16be', length: 2 });
    expect(detectBom(bytes(0xff, 0xfe))).toEqual({ bom: 'utf-16le', length: 2 });
  });

  it('REQ-GRM-009 input without a BOM or charset decodes as UTF-8', () => {
    expect(detectBom(ascii('UNA'))).toBeUndefined();
    expect(detectBom(bytes())).toBeUndefined();
    expect(decode(bytes(0xc3, 0xa9, 0x41))).toBe('éA');
    expect(encodeOrThrow('é')).toEqual(bytes(0xc3, 0xa9));
  });

  it('REQ-GRM-009 bytes the charset does not define are PARSE_SYNTAX, not replacement characters', () => {
    expect(() => decode(bytes(0x41, 0xc3))).toThrow(
      expect.objectContaining({ code: 'PARSE_SYNTAX' }),
    );
    // 0xA5 is undefined in ISO-8859-3 (UNOG).
    expect(() => decode(bytes(0xa5), 'UNOG')).toThrow(
      expect.objectContaining({ code: 'PARSE_SYNTAX' }),
    );
    // A replacement character that is really in the input survives.
    expect(decode(bytes(0xef, 0xbf, 0xbd))).toBe('\uFFFD');
  });

  // iconv-lite encodes U+FFFD back to an undefined byte (0xFF in ascii), so a re-encode
  // comparison alone would accept that byte as a real replacement character.
  it.each(['UNOA', 'UNOB', 'X12-BASIC', 'X12-EXTENDED', 'US-ASCII'])(
    'REQ-GRM-009 byte 0xFF in %s is PARSE_SYNTAX, not a replacement character',
    (id) => {
      expect(() => decode(bytes(0x41, 0xff), id)).toThrow(
        expect.objectContaining({
          code: 'PARSE_SYNTAX',
          details: { charset: id, position: 1, offset: 1 },
        }),
      );
    },
  );

  it.each([
    ['UNOF', 0xff],
    ['UNOG', 0xf0],
    ['UNOI', 0xff],
    ['UNOJ', 0xff],
  ])(
    'REQ-GRM-009 an undefined byte in %s is PARSE_SYNTAX even where U+FFFD encodes to it',
    (id, b) => {
      expect(() => decode(bytes(0x41, b), id)).toThrow(
        expect.objectContaining({
          code: 'PARSE_SYNTAX',
          details: { charset: id, position: 1, offset: 1 },
        }),
      );
    },
  );

  it('REQ-GRM-009 truncated UTF-16 LE input is PARSE_SYNTAX, never silently shortened', () => {
    const syntax = expect.objectContaining({ code: 'PARSE_SYNTAX' });
    expect(() => decode(bytes(0xff, 0xfe, 0x41, 0x00, 0x42))).toThrow(syntax);
    expect(() => decode(bytes(0xff, 0xfe, 0x41))).toThrow(syntax);
    expect(() => decode(bytes(0x41, 0x00, 0x42), 'UTF-16LE')).toThrow(syntax);
    expect(decode(bytes(0xff, 0xfe, 0x41, 0x00))).toBe('A');
  });

  it('REQ-GRM-009 truncated UTF-16 BE input is PARSE_SYNTAX, never silently shortened', () => {
    const syntax = expect.objectContaining({ code: 'PARSE_SYNTAX' });
    expect(() => decode(bytes(0xfe, 0xff, 0x00, 0x41, 0x00))).toThrow(syntax);
    expect(() => decode(bytes(0x00, 0x41, 0x00), 'UTF-16BE')).toThrow(syntax);
    expect(decode(bytes(0xfe, 0xff, 0x00, 0x41))).toBe('A');
  });

  it('REQ-GRM-009 truncated UNOY (UCS-4) input is PARSE_SYNTAX, never silently shortened', () => {
    const syntax = expect.objectContaining({ code: 'PARSE_SYNTAX' });
    for (const extra of [1, 2, 3]) {
      const input = bytes(0, 0, 0, 0x41, ...new Array<number>(extra).fill(0));
      expect(() => decode(input, 'UNOY')).toThrow(syntax);
    }
  });

  it('REQ-GRM-009 a lone surrogate code point is PARSE_SYNTAX in UNOY and UTF-16', () => {
    const syntax = expect.objectContaining({ code: 'PARSE_SYNTAX' });
    expect(() => decode(bytes(0, 0, 0xd8, 0), 'UNOY')).toThrow(syntax);
    expect(() => decode(bytes(0x41, 0x00, 0x00, 0xd8), 'UTF-16LE')).toThrow(syntax);
    // A proper surrogate pair still decodes.
    expect(decode(bytes(0x3d, 0xd8, 0x00, 0xde), 'UTF-16LE')).toBe('😀');
  });
});

describe('XML prolog encoding (WP-103 AC4)', () => {
  it('REQ-GRM-009 a prolog naming ISO-8859-1 selects ISO-8859-1', () => {
    const doc = ascii('<?xml version="1.0" encoding="ISO-8859-1"?><a>\xe9</a>');
    const encoding = detectXmlEncoding(doc);
    expect(encoding).toBe('ISO-8859-1');
    expect(decode(doc, encoding)).toContain('<a>é</a>');
  });

  it('REQ-GRM-009 a prolog without encoding, or no prolog, selects UTF-8', () => {
    expect(detectXmlEncoding(ascii('<?xml version="1.0"?><a/>'))).toBe('UTF-8');
    expect(detectXmlEncoding(ascii('<a/>'))).toBe('UTF-8');
    expect(detectXmlEncoding(bytes())).toBe('UTF-8');
  });

  it('REQ-GRM-009 single quotes and lower-case names are accepted', () => {
    expect(detectXmlEncoding(ascii("<?xml version='1.0' encoding='windows-1252' ?>"))).toBe(
      'WINDOWS-1252',
    );
  });

  it('REQ-GRM-009 a BOM wins over the prolog, and UTF-16 prologs without a BOM are read', () => {
    expect(detectXmlEncoding(bytes(0xef, 0xbb, 0xbf, ...ascii('<?xml version="1.0"?>')))).toBe(
      'UTF-8',
    );
    const le = Uint8Array.from(iconv.encode('<?xml version="1.0" encoding="UTF-16"?>', 'utf-16le'));
    expect(detectXmlEncoding(le)).toBe('UTF-16');
    const be = Uint8Array.from(iconv.encode('<?xml version="1.0"?><a/>', 'utf-16be'));
    expect(detectXmlEncoding(be)).toBe('UTF-16BE');
    expect(decode(be, detectXmlEncoding(be))).toBe('<?xml version="1.0"?><a/>');
    expect(detectXmlEncoding(bytes(0xff, 0xfe, 0x3c, 0x00))).toBe('UTF-16LE');
  });
});

describe('decoding large single-byte input (WP-113, REQ-GRM-005)', () => {
  const all = Uint8Array.from({ length: 256 }, (_, b) => b);

  it.each(['UNOC', 'ISO-8859-1', 'latin1'])(
    'REQ-GRM-005 %s decodes every byte to the code point of its value, as iconv-lite does',
    (id) => {
      const expected = iconv.decode(all as Parameters<typeof iconv.decode>[0], 'latin1');
      expect(decode(all, id)).toBe(expected);
      expect([...decode(all, id)].map((c) => c.charCodeAt(0))).toEqual([...all]);
    },
  );

  it.each(['UNOA', 'UNOB', 'X12-BASIC', 'US-ASCII'])(
    'REQ-GRM-005 %s decodes ASCII input directly and still rejects a byte over 0x7F',
    (id) => {
      expect(decode(ascii('UNB+UNOA:3'), id)).toBe('UNB+UNOA:3');
      expect(() => decode(bytes(0x41, 0x42, 0x80), id)).toThrow(
        expect.objectContaining({
          code: 'PARSE_SYNTAX',
          details: { charset: id, position: 2, offset: 2 },
        }),
      );
    },
  );

  it('REQ-GRM-005 a subarray decodes only its own bytes', () => {
    const view = ascii('xxUNBxx').subarray(2, 5);
    expect(decode(view, 'UNOC')).toBe('UNB');
    expect(decode(view, 'UNOA')).toBe('UNB');
    expect(decode(view, 'UTF-8')).toBe('UNB');
  });
});

describe('WP-119 readingCharset: one UTF-16 byte order for a whole input (SPEC-Q-210)', () => {
  it('WP-119 AC1 REQ-GRM-009 plain UTF-16 without a BOM is big-endian', () => {
    expect(readingCharset(resolveCharset('UTF-16')).encoding).toBe('utf-16be');
    expect(readingCharset(resolveCharset('utf16')).encoding).toBe('utf-16be');
  });

  it('WP-119 AC3 REQ-GRM-009 a BOM decides, and other charsets are unchanged', () => {
    const plain = resolveCharset('UTF-16');
    expect(readingCharset(plain, { bom: 'utf-16le', length: 2 }).encoding).toBe('utf-16le');
    expect(readingCharset(plain, { bom: 'utf-16be', length: 2 }).encoding).toBe('utf-16be');
    expect(readingCharset(plain, { bom: 'utf-8', length: 3 }).encoding).toBe('utf-8');
    for (const name of ['UTF-16LE', 'UTF-16BE', 'UTF-8', 'ISO-8859-1']) {
      expect(readingCharset(resolveCharset(name))).toEqual(resolveCharset(name));
    }
  });
});
