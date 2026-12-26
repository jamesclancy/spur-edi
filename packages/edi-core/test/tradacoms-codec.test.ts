// The TRADACOMS codec (WP-702): section 9 "TRADACOMS", Q-741 and Q-825. Messages wrap the invented
// ZZDEMO message type of the sample grammar in a real envelope (Q-740).
import { SpurError } from '@spur/domain';
import type { GrammarDocument } from '@spur/grammar';
import * as fc from 'fast-check';
import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import { scanTradacomsWithIssues } from '../src/codecs/tradacoms/tokenizer.ts';
import {
  createCodecRegistry,
  type Issue,
  MAX_CODEC_ISSUES,
  type Node,
  parseDocument,
  type RecordToken,
  scanTradacomsEnvelope,
  serializeDocument,
  tokenizeTradacoms,
  tradacomsCodec,
} from '../src/index.ts';
import { sampleGrammar } from './property/helpers.ts';

const grammar = sampleGrammar('tradacoms');
const doc = grammar.grammar;
const registry = createCodecRegistry();
const latin1 = (text: string): Uint8Array => new Uint8Array(iconv.encode(text, 'latin1'));
const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

const STX = "STX=ANAA:1+5012345000017:SENDER CO+5012345000024:RECEIVER CO+261226+TX0001++ZZDEMO'";
const message = (ref: number, lines = 1, count = lines + 3): string =>
  `MHD=${ref}+ZZDEMO:1'ZHD=DEMO-${ref}+261221'${Array.from(
    { length: lines },
    (_, i) => `ZLN=${i + 1}+ACME-42:Widget+3'`,
  ).join('')}MTR=${count}'`;
const transmission = (...messages: string[]): string =>
  `${STX}${messages.join('')}END=${messages.length}'`;

/** Tokenizes, reading every record; returns records and issues. */
function tokenize(input: string | Uint8Array, g: GrammarDocument = doc) {
  const result = tokenizeTradacoms(typeof input === 'string' ? latin1(input) : input, g);
  const records = [...result.records];
  return { records, issues: result.issues, interchanges: result.interchanges };
}

const codes = (issues: readonly Issue[]): string[] => issues.map((i) => i.code);

describe('WP-702 TRADACOMS reader', () => {
  it('REQ-GRM-014 the default registry serves tradacoms with tokenize, write and scanEnvelope', () => {
    expect(registry.get('tradacoms')).toBe(tradacomsCodec);
    expect(tradacomsCodec.scanEnvelope).toBeTypeOf('function');
  });

  it('REQ-GRM-006 a canonical transmission reads without issues and writes back byte-equal', () => {
    const input = transmission(message(1), message(2, 2));
    const parsed = parseDocument(latin1(input), grammar, { registry });
    expect(parsed.issues).toEqual([]);
    const stx = parsed.tree.c?.[0];
    expect(stx?.f).toMatchObject({
      syntax: { code: 'ANAA', version: '1' },
      from: { code: '5012345000017', name: 'SENDER CO' },
      senderRef: 'TX0001',
      appRef: 'ZZDEMO',
    });
    expect(text(serializeDocument(parsed.tree, grammar, { registry }).bytes)).toBe(input);
  });

  it('REQ-GRM-010 AC4 a release character keeps each special character in the value; the writer releases it again', () => {
    const input = transmission(
      "MHD=1+ZZDEMO:1'ZHD=O?'NEIL?+SON?:?=??+261221'ZLN=1+ACME?:42:Wid?'get+3'MTR=4'",
    );
    const parsed = parseDocument(latin1(input), grammar, { registry });
    expect(parsed.issues).toEqual([]);
    const message = parsed.tree.c?.[1];
    expect(message?.c?.[1]?.f.orderNumber).toBe("O'NEIL+SON:=?");
    expect(message?.c?.[2]?.f.item).toEqual({ code: 'ACME:42', text: "Wid'get" });
    expect(text(serializeDocument(parsed.tree, grammar, { registry }).bytes)).toBe(input);
  });

  it('REQ-GRM-010 empty positions before data are kept; trailing separators are accepted on read', () => {
    const { records, issues } = tokenize(
      transmission("MHD=1+ZZDEMO:1'ZHD=DEMO-1+261221+++'ZLN=1+:Widget:+3'MTR=4'"),
    );
    expect(issues).toEqual([]);
    expect(records.find((r) => r.id === 'ZLN')?.fields.item).toEqual({ text: 'Widget' });
    expect(records.find((r) => r.id === 'ZHD')?.fields).toEqual({
      orderNumber: 'DEMO-1',
      orderDate: '261221',
    });
    const tree: Node = { rec: 'ZZDEMO_1', f: {}, c: [{ rec: 'ZLN', f: { item: { text: 'W' } } }] };
    expect(text(tradacomsCodec.write(tree, grammar).bytes)).toBe("ZLN=+:W'");
  });

  it('Q-825 one CR, LF or CRLF after a terminator is skipped; the writer emits none', () => {
    const canonical = transmission(message(1), message(2));
    for (const eol of ['\r\n', '\n', '\r']) {
      const input = canonical.replaceAll("'", `'${eol}`);
      const parsed = parseDocument(latin1(input), grammar, { registry });
      expect(parsed.issues).toEqual([]);
      expect(text(serializeDocument(parsed.tree, grammar, { registry }).bytes)).toBe(canonical);
    }
    // A second line break is not skipped: it starts the next segment.
    expect(codes(tokenize(canonical.replace("'MHD", "'\n\nMHD")).issues)).toContain('PARSE_SYNTAX');
  });

  it('Q-825 the STX syntax rules identifier may be any with version 1', () => {
    expect(tokenize(transmission(message(1)).replace('ANAA:1', 'ANA:1')).issues).toEqual([]);
    const { issues } = tokenize(transmission(message(1)).replace('ANAA:1', 'ANAA:2'));
    expect(issues).toMatchObject([{ code: 'ENVELOPE_INVALID', recordId: 'STX', segment: 1 }]);
  });

  it('REQ-GRM-009 the default charset is ISO-8859-1; a byte the grammar charset does not define is a syntax issue', () => {
    const input = latin1(transmission("MHD=1+ZZDEMO:1'ZHD=CAF\u00c9+261221'ZLN=1+A+3'MTR=4'"));
    const { records, issues } = tokenize(input);
    expect(issues).toEqual([]);
    expect(records.find((r) => r.id === 'ZHD')?.fields.orderNumber).toBe('CAF\u00c9');
    const ascii = { ...doc, syntax: { ...doc.syntax, charset: 'X12-BASIC' } };
    const bad = tokenize(input, { ...ascii, syntax: { ...ascii.syntax, charset: 'UTF-8' } });
    expect(bad.issues.map((i) => [i.code, i.segment])).toContainEqual(['PARSE_SYNTAX', 3]);
  });

  it('REQ-GRM-009 a charset that cannot carry the special characters is GRAMMAR_INVALID', () => {
    const utf16 = { ...doc, syntax: { ...doc.syntax, charset: 'UTF-16LE' } };
    expect(() => tokenizeTradacoms(latin1(STX), utf16)).toThrow(SpurError);
  });

  it('REQ-GRM-004 bad input gives issues: empty input, a bad tag, a segment outside a message, a missing terminator', () => {
    expect(tokenize(' \r\n').issues).toMatchObject([{ code: 'PARSE_SYNTAX', offset: 0 }]);
    expect(codes(tokenize(`${STX}zz=1'END=0'`).issues)).toEqual(['PARSE_SYNTAX']);
    expect(tokenize(`${STX}ZHD=1'END=0'`).issues).toMatchObject([
      { code: 'ENVELOPE_INVALID', recordId: 'ZHD', segment: 2, offset: STX.length },
    ]);
    expect(codes(tokenize(transmission(message(1)).slice(0, -1)).issues)).toEqual(['PARSE_SYNTAX']);
    expect(tokenize(`${transmission(message(1))}\r\n\r\n`).issues).toEqual([]);
  });

  it('REQ-GRM-004 missing trailers and stray envelope segments are ENVELOPE_INVALID', () => {
    const cases: [string, string[]][] = [
      [`${STX}MHD=1+ZZDEMO:1'ZHD=A+261221'`, ['MTR', 'END']],
      [`${STX}BAT=1'${message(1)}END=1'`, ['EOB']],
      [`${STX}BAT=1'MHD=1+ZZDEMO:1'BAT=2'EOB=1'END=1'`, ['MTR', 'EOB']],
      [`${STX}EOB=0'MTR=1'END=0'`, ['EOB', 'MTR']],
      ["BAT=1'EOB=0'END=0'", ['BAT', 'END']],
      [`${STX}${message(1)}${STX}${message(1)}END=1'`, ['END']],
    ];
    for (const [input, recordIds] of cases) {
      const { issues } = tokenize(input);
      expect(
        issues.map((i) => i.recordId),
        input,
      ).toEqual(recordIds);
      for (const issue of issues) {
        expect(issue).toMatchObject({ code: 'ENVELOPE_INVALID' });
        expect(issue.segment).toBeTypeOf('number');
        expect(issue.offset).toBeTypeOf('number');
      }
    }
  });

  it('REQ-GRM-014 an input of bare messages, as a document range, reads without transmission checks', () => {
    const { records, issues, interchanges } = tokenize(message(7));
    expect(issues).toEqual([]);
    expect(interchanges).toEqual([]);
    expect(records.map((r) => r.id)).toEqual(['MHD', 'ZHD', 'ZLN', 'MTR']);
  });

  it('REQ-GRM-014 reading issues first tokenizes the rest and keeps the records', () => {
    const result = tokenizeTradacoms(latin1(transmission(message(1))), doc);
    expect(result.issues).toEqual([]);
    expect([...result.records]).toHaveLength(6);
    expect([...result.records]).toEqual([]);
  });

  it('REQ-CON-004 fuzzed bytes become issues or records, never a throw', () => {
    const sample = latin1(transmission(message(1), message(2)));
    fc.assert(
      fc.property(
        fc.nat(sample.length),
        fc.nat(sample.length),
        fc.uint8Array({ maxLength: 8 }),
        (at, cut, insert) => {
          const start = Math.min(at, cut);
          const input = Buffer.concat([
            sample.subarray(0, start),
            insert,
            sample.subarray(Math.max(at, cut)),
          ]);
          const issues = parseDocument(input, grammar, { registry }).issues;
          for (const issue of issues) expect(issue.code).toBeTypeOf('string');
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('WP-702 AC3 envelope counts and the message reference sequence', () => {
  it('REQ-GRM-004 AC3 a wrong MTR segment count is ENVELOPE_INVALID with record id, segment number and byte offset', () => {
    const first = message(1);
    const { issues } = tokenize(transmission(first, message(2, 1, 5)));
    const mtrOffset = STX.length + first.length + message(2).lastIndexOf('MTR');
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'ENVELOPE_INVALID',
        kind: 'envelope.countMismatch',
        recordId: 'MTR',
        nodePath: 'MTR[2]',
        segment: 9,
        offset: mtrOffset,
      }),
    ]);
  });

  it('REQ-GRM-004 AC3 a wrong END message count is ENVELOPE_INVALID; END counts messages inside batches', () => {
    const input = `${STX}BAT=1'${message(1)}EOB=1'BAT=2'${message(2)}EOB=1'END=2'`;
    expect(tokenize(input).issues).toEqual([]);
    const wrong = input.replace('END=2', 'END=1');
    expect(tokenize(wrong).issues).toEqual([
      expect.objectContaining({
        code: 'ENVELOPE_INVALID',
        kind: 'envelope.countMismatch',
        recordId: 'END',
        segment: 14,
        offset: wrong.lastIndexOf('END'),
      }),
    ]);
  });

  it('REQ-GRM-004 AC3 Q-825 a gap or repeat in the MHD message references is ENVELOPE_INVALID', () => {
    for (const refs of [
      [1, 3],
      [1, 1],
      [2, 2],
    ]) {
      const first = message(refs[0] as number);
      const { issues } = tokenize(transmission(first, message(refs[1] as number)));
      expect(issues.length, refs.join()).toBe(1);
      expect(issues[0]).toMatchObject({
        code: 'ENVELOPE_INVALID',
        kind: 'envelope.sequenceMismatch',
        recordId: 'MHD',
      });
      expect(issues[0]?.segment).toBe(refs[0] === 1 ? 6 : 2);
    }
    // The sequence starts again in each transmission.
    expect(tokenize(transmission(message(1)) + transmission(message(1))).issues).toEqual([]);
  });

  it('REQ-GRM-004 AC8 more than 1,000 issues are capped with one summary issue', () => {
    const n = MAX_CODEC_ISSUES + 50;
    const messages = Array.from({ length: n }, (_, i) => message(i + 1, 1, 9));
    const { issues } = tokenize(transmission(...messages));
    expect(issues).toHaveLength(MAX_CODEC_ISSUES + 1);
    expect(issues.at(-1)).toMatchObject({
      code: 'ENVELOPE_INVALID',
      severity: 'error',
      message: `50 further issues were suppressed after the first ${MAX_CODEC_ISSUES}`,
    });
  });

  it('REQ-GRM-004 Q-183 the tokenizer stops before the tree passes the node bound', () => {
    const messages = Array.from({ length: 50 }, (_, i) => message(i + 1));
    const result = tokenizeTradacoms(latin1(transmission(...messages)), doc, { maxNodes: 40 });
    const records: RecordToken[] = [...result.records];
    expect(records.length).toBeLessThan(40);
    expect(result.issues.at(-1)).toMatchObject({ code: 'PARSE_STRUCTURE' });
    const huge = `${STX}ZHD=${'A'.repeat(70_000)}'`;
    expect(tokenize(huge).issues.at(-1)?.message).toContain('longer than 65536 bytes');
  });
});

describe('WP-702 AC2 envelope scan', () => {
  it('REQ-ENG-008 AC2 one interchange per STX..END, one group per BAT..EOB, one boundary per MHD..MTR', () => {
    const m1 = message(1);
    const m2 = message(2, 2);
    const m3 = message(3);
    const t1 = `${STX}BAT=1'${m1}EOB=1'BAT=2'${m2}EOB=1'END=2'`;
    // A reconciliation message is a document like any other (Q-741 point 1, Q-825).
    const t2 = `${STX}${m1}MHD=2+RSGRSG:2'ZHD=TX0001+261221'MTR=3'END=2'`;
    const input = `${t1}\r\n${t2}${transmission(m1, message(2), m3).slice(0, -6)}`;
    const scanned = scanTradacomsEnvelope(latin1(input));
    const tokenized = tokenize(input).interchanges;
    expect(scanned).toEqual(tokenized);
    expect(scanned).toHaveLength(3);
    const [first, second, third] = scanned;
    expect(first?.range).toEqual({ start: 0, end: t1.length });
    expect(first?.groups.map((g) => g.range)).toEqual([
      { start: t1.indexOf('BAT=1'), end: t1.indexOf('BAT=2') },
      { start: t1.indexOf('BAT=2'), end: t1.lastIndexOf('END=') },
    ]);
    expect(first?.groups[0]?.header.fields).toEqual({ BAT01: '1' });
    expect(first?.groups[0]?.trailer?.fields).toEqual({ EOB01: '1' });
    expect(first?.header.fields.STX01).toEqual({ '01': 'ANAA', '02': '1' });
    expect(first?.trailer?.fields).toEqual({ END01: '2' });
    expect(first?.documents).toEqual([
      {
        range: { start: t1.indexOf(m1), end: t1.indexOf(m1) + m1.length },
        messageType: 'ZZDEMO_1',
        reference: '1',
        group: 0,
      },
      {
        range: { start: t1.indexOf(m2), end: t1.indexOf(m2) + m2.length },
        messageType: 'ZZDEMO_1',
        reference: '2',
        group: 1,
      },
    ]);
    expect(second?.range.start).toBe(t1.length + 2);
    expect(second?.documents.map((d) => [d.messageType, d.reference, d.group])).toEqual([
      ['ZZDEMO_1', '1', undefined],
      ['RSGRSG_2', '2', undefined],
    ]);
    expect(third?.trailer).toBeUndefined();
    expect(third?.documents).toHaveLength(3);
    // Every range tokenizes alone to the records the full tokenize gave for it.
    const all = tokenize(input).records;
    for (const ic of scanned) {
      for (const d of ic.documents) {
        const alone = tokenize(latin1(input).subarray(d.range.start, d.range.end));
        expect(alone.issues).toEqual([]);
        const inside = (offset = -1): boolean => offset >= d.range.start && offset < d.range.end;
        const fromFull = all.filter((r) => inside(r.offset));
        expect(alone.records.map((r) => [r.id, r.fields])).toEqual(
          fromFull.map((r) => [r.id, r.fields]),
        );
      }
    }
  });

  it('REQ-ENG-008 the scan reads body segments for their tag alone', () => {
    const input = latin1(transmission("MHD=1+ZZDEMO:1'ZHD=\u00ff\u00fe+261221'zzz=1'MTR=4'"));
    const ascii = { ...doc, syntax: { ...doc.syntax, charset: 'UTF-8' } };
    expect(codes(tokenize(input, ascii).issues)).toContain('PARSE_SYNTAX');
    const [ic] = scanTradacomsEnvelope(input);
    expect(ic?.documents).toHaveLength(1);
    expect(scanTradacomsEnvelope(new Uint8Array())).toEqual([]);
  });
});

describe('WP-702 TRADACOMS writer', () => {
  it('REQ-GRM-010 the writer numbers messages 1..n and fills MTR and END counts', () => {
    const wrong = transmission(message(1, 1, 0), message(2, 2, 0))
      .replace('MHD=1+', 'MHD=5+')
      .replace('MHD=2+', 'MHD=9+')
      .replace(/END=\d+/, 'END=0');
    const parsed = parseDocument(latin1(wrong), grammar, { registry });
    const written = serializeDocument(parsed.tree, grammar, { registry });
    expect(text(written.bytes)).toBe(transmission(message(1), message(2, 2)));
  });

  it('REQ-GRM-009 AC5 a character outside the grammar charset is a FIELD_INVALID error on write', () => {
    const parsed = parseDocument(latin1(transmission(message(1))), grammar, { registry });
    const zhd = parsed.tree.c?.[1]?.c?.[1] as Node;
    zhd.f.orderNumber = 'DEMO-\u20ac';
    const written = tradacomsCodec.write(parsed.tree, grammar);
    expect(written.issues).toEqual([
      expect.objectContaining({
        code: 'FIELD_INVALID',
        severity: 'error',
        recordId: 'ZHD',
        nodePath: 'MESSAGE[1]/ZHD[1]',
        field: 'orderNumber',
      }),
    ]);
    const utf8 = { ...doc, syntax: { ...doc.syntax, charset: 'UTF-8' } };
    const asUtf8 = tradacomsCodec.write(parsed.tree, { checksum: '', grammar: utf8 });
    expect(asUtf8.issues).toEqual([]);
    expect(Buffer.from(asUtf8.bytes).toString('utf8')).toContain('DEMO-\u20ac');
  });

  it('REQ-GRM-010 fields without a position and repeated values are FIELD_INVALID', () => {
    const tree: Node = {
      rec: 'ZZDEMO_1',
      f: {},
      c: [
        { rec: 'ZHD', f: { nope: 'x', orderNumber: ['a', 'b'] } },
        { rec: 'ZLN', f: { item: { bogus: 'x', code: 'A' }, ZLN05: 'E' } },
      ],
    };
    const written = tradacomsCodec.write(tree, grammar);
    expect(written.issues.map((i) => i.field)).toEqual(['nope', 'orderNumber', 'item.bogus']);
    expect(text(written.bytes)).toBe("ZHD='ZLN=+A+++E'");
  });
});

describe('WP-702 review: transmission bounds, line breaks and the scan', () => {
  it('REQ-GRM-004 a message after END in a transmission input is ENVELOPE_INVALID per segment', () => {
    const t = transmission(message(1));
    const stray = message(5);
    const { issues } = tokenize(t + stray);
    expect(issues).toEqual(
      ['MHD', 'ZHD', 'ZLN', 'MTR'].map((recordId, i) =>
        expect.objectContaining({ code: 'ENVELOPE_INVALID', recordId, segment: 7 + i }),
      ),
    );
    expect(issues[0]?.offset).toBe(t.length);
    expect(scanTradacomsWithIssues(latin1(t + stray)).issues).toEqual(
      issues.map((i) => ({ ...i, message: expect.any(String) })),
    );
  });

  it('REQ-GRM-004 a message before the first STX is ENVELOPE_INVALID once the input has a transmission', () => {
    const stray = message(9);
    const { issues } = tokenize(stray + transmission(message(1)));
    expect(issues.map((i) => [i.code, i.recordId, i.segment, i.offset])).toEqual([
      ['ENVELOPE_INVALID', 'MHD', 1, 0],
      ['ENVELOPE_INVALID', 'ZHD', 2, stray.indexOf('ZHD')],
      ['ENVELOPE_INVALID', 'ZLN', 3, stray.indexOf('ZLN')],
      ['ENVELOPE_INVALID', 'MTR', 4, stray.indexOf('MTR')],
    ]);
    // Without any STX the same message is a bare document range.
    expect(tokenize(stray).issues).toEqual([]);
  });

  it('Q-825 only a line break directly after a terminator is skipped, not leading white space', () => {
    expect(codes(tokenize(`\r\n${transmission(message(1))}`).issues)).toContain('PARSE_SYNTAX');
    expect(codes(tokenize(` ${transmission(message(1))}`).issues)).toContain('PARSE_SYNTAX');
  });

  it('REQ-ENG-008 a transmission without END ends after its last segment', () => {
    const t = transmission(message(1)).slice(0, -"END=1'".length);
    const [ic] = scanTradacomsEnvelope(latin1(`${t}\r\n`));
    expect(ic?.range).toEqual({ start: 0, end: t.length });
    expect(tokenize(`${t}\r\n`).interchanges[0]?.range).toEqual({ start: 0, end: t.length });
  });

  it('REQ-ENG-008 the scan rejects the same bad tags as the tokenizer, four characters included', () => {
    const input = latin1(transmission("MHD=1+ZZDEMO:1'ZHD=A+261221'ZHDX=1'ABCD'ZLN=1+A+3'MTR=4'"));
    const scanned = scanTradacomsWithIssues(input);
    const { issues } = tokenize(input);
    expect(codes(issues)).toEqual(['PARSE_SYNTAX', 'PARSE_SYNTAX']);
    expect(scanned.issues).toEqual(issues);
  });

  it('REQ-GRM-004 AC8 PARSE_SYNTAX issues count toward the cap', () => {
    const bad = "zz=1'".repeat(MAX_CODEC_ISSUES + 20);
    const { issues } = tokenize(transmission(`MHD=1+ZZDEMO:1'${bad}ZHD=A+261221'ZLN=1+A+3'MTR=4'`));
    expect(issues).toHaveLength(MAX_CODEC_ISSUES + 1);
    expect(issues.at(-1)).toMatchObject({
      code: 'PARSE_SYNTAX',
      message: `20 further issues were suppressed after the first ${MAX_CODEC_ISSUES}`,
    });
  });
});
