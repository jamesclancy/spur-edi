// WP-117: the compact EDIFACT envelope store (Q-198 decision). Files of many tiny interchanges
// parse with every boundary and envelope identifier (REQ-PRT-001), entries are built when read
// with their record tokens read again from the input, and the budget stays as a backstop for
// input that is almost all envelope (REQ-GRM-004, REQ-GRM-005, REQ-GRM-007).
import { describe, expect, it } from 'vitest';
import { defineLazy, lazyList, NONE, Table } from '../src/codecs/edifact/envelope-store.ts';
import {
  type EdifactInterchangeInfo,
  type Issue,
  MAX_EDIFACT_ISSUES,
  parseEdifactInterchange,
  snapshotEdifactEnvelope,
  streamEdifactInterchange,
  tokenizeEdifact,
} from '../src/index.ts';
import { TINY_BYTES, tinyIds, tinyInterchanges } from './edifact-peak-cases.ts';
import { ordersGrammar } from './grammar.ts';

const grammar = ordersGrammar();
const latin1 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'latin1'));
const MIB = 1024 * 1024;
const budgetIssue = /more interchanges, groups and messages than its size allows/;
const envelopeIssues = (issues: readonly Issue[]) =>
  issues.filter((i) => i.code === 'ENVELOPE_INVALID');

describe('WP-117 compact store parts', () => {
  it('REQ-GRM-005 Q-198 a table grows by chunks and keeps every cell', () => {
    const table = new Table(3);
    for (let i = 0; i < 2_500; i++) {
      const row = table.add();
      table.set(row, 0, i);
      table.set(row, 2, i * 2);
    }
    expect(table.length).toBe(2_500);
    expect(table.get(2_499, 0)).toBe(2_499);
    expect(table.get(1_024, 2)).toBe(2_048);
    expect(table.get(7, 1)).toBe(NONE);
  });

  it('REQ-GRM-005 Q-198 a lazy list behaves as a read-only array and keeps no entry', () => {
    let built = 0;
    const list = lazyList(3, (i) => {
      built++;
      return { i };
    });
    expect(Array.isArray(list)).toBe(true);
    expect(list).toHaveLength(3);
    expect(list).toEqual([{ i: 0 }, { i: 1 }, { i: 2 }]);
    expect(JSON.stringify(list)).toBe('[{"i":0},{"i":1},{"i":2}]');
    expect(list.map((e) => e.i)).toEqual([0, 1, 2]);
    expect([...list]).toHaveLength(3);
    expect(Object.keys(list)).toEqual(['0', '1', '2']);
    expect(1 in list).toBe(true);
    expect(3 in list).toBe(false);
    expect(list[3]).toBeUndefined();
    expect(list.at(-1)).toEqual({ i: 2 });
    expect(Object.getOwnPropertyDescriptor(list, 'length')?.value).toBe(3);
    expect(Object.getOwnPropertyDescriptor(list, 'x')).toBeUndefined();
    // Built anew on every read.
    expect(list[0]).not.toBe(list[0]);
    const before = built;
    void list[1];
    expect(built).toBe(before + 1);
    expect(Reflect.set(list, 0, 1)).toBe(false);
    expect(Reflect.deleteProperty(list, 0)).toBe(false);
    expect(Reflect.defineProperty(list, 'x', { value: 1 })).toBe(false);
  });

  it('REQ-GRM-005 Q-198 a lazy property is computed once and is seen by JSON and equality', () => {
    let made = 0;
    const target = { a: 1 };
    defineLazy(target, 'b', () => ++made);
    expect(made).toBe(0);
    expect(target).toEqual({ a: 1, b: 1 });
    expect(JSON.stringify(target)).toBe('{"a":1,"b":1}');
    expect(made).toBe(1);
  });
});

describe('WP-117 entries built when read', () => {
  const UNB = "UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1'";
  const group =
    "UNG+ORDERS+G:14+R:ZZ+261221:1200+GR1'UNH+1+ORDERS:D:96A:UN'BGM+220+PO-1+9'UNT+3+1'UNE+1+GR1'";

  it('REQ-GRM-007 REQ-PRT-001 header, trailer and group tokens are read again from the input', () => {
    const result = tokenizeEdifact(latin1(`${UNB}${group}UNZ+1+REF1'`), grammar);
    const ic = result.interchanges?.[0] as EdifactInterchangeInfo;
    expect(ic.header).toMatchObject({ id: 'UNB', segment: 1, offset: 0 });
    // Kept on the entry once read.
    expect(ic.header).toBe(ic.header);
    expect(ic.trailer).toMatchObject({ id: 'UNZ', fields: { '0036': '1', '0020': 'REF1' } });
    expect(ic.groups[0]?.header.fields['0048']).toBe('GR1');
    expect(ic.groups[0]?.trailer?.fields['0060']).toBe('1');
    expect(ic.edifact.groups[0]).toEqual({
      reference: 'GR1',
      messageGroupId: 'ORDERS',
      sender: { id: 'G', qualifier: '14' },
      recipient: { id: 'R', qualifier: 'ZZ' },
    });
    expect(ic.documents[0]).toEqual({
      range: { start: UNB.length + group.indexOf('UNH'), end: UNB.length + group.indexOf('UNE') },
      messageType: 'ORDERS',
      reference: '1',
      group: 0,
    });
  });

  it('REQ-GRM-007 an open interchange and group have no trailer', () => {
    const result = tokenizeEdifact(latin1(`${UNB}UNG+ORDERS+G+R+1:1+GR1'`), grammar);
    const ic = result.interchanges?.[0] as EdifactInterchangeInfo;
    expect(ic).not.toHaveProperty('trailer');
    expect(ic.groups[0]).not.toHaveProperty('trailer');
    expect(ic.edifact.groups[0]).toEqual({
      reference: 'GR1',
      messageGroupId: 'ORDERS',
      sender: { id: 'G' },
      recipient: { id: 'R' },
    });
  });

  it('REQ-GRM-007 a UNB read with other separators than it leaves in effect is read again the same', () => {
    // Syntax version 4 without a UNA: the UNB is read without a repetition separator, so its
    // `*` is data, and the repetition separator applies after it.
    const v4 = "UNB+UNOC:4+SEND*ER:14+RECEIVER1:ZZ+20261221:1200+REF1'";
    const result = tokenizeEdifact(latin1(`${v4}UNZ+0+REF1'`), grammar);
    const ic = result.interchanges?.[0] as EdifactInterchangeInfo;
    expect(ic.edifact.sender.id).toBe('SEND*ER');
    expect(ic.edifact.separators.repetition).toBe('*');
    expect(ic.header.fields.S002).toEqual({ '0004': 'SEND*ER', '0007': '14' });
  });

  it('REQ-GRM-009 entries of a UTF-8 interchange are read again with byte offsets', () => {
    const unb = "UNB+UNOW:3+SÉNDER:14+RECEIVER1:ZZ+261221:1200+REF1'";
    const msg = "UNH+Ä1+ORDERS:D:96A:UN'BGM+220+PO-1+9'UNT+3+Ä1'";
    const bytes = new TextEncoder().encode(`${unb}${msg}UNZ+1+REF1'`);
    const result = tokenizeEdifact(bytes, grammar);
    const ic = result.interchanges?.[0] as EdifactInterchangeInfo;
    expect(ic.edifact.sender.id).toBe('SÉNDER');
    const start = new TextEncoder().encode(unb).length;
    expect(result.messages[0]).toMatchObject({ range: { start }, reference: 'Ä1' });
  });
});

describe('WP-117 many tiny interchanges', () => {
  // A 16 MiB input: tokenizing it takes about 2 s here and CI is about 5x slower.
  it('REQ-GRM-005 Q-198 REQ-PRT-001 a 16 MiB file of tiny interchanges parses with every boundary and identifier', {
    timeout: 60_000,
  }, () => {
    const n = Math.ceil((16 * MIB) / TINY_BYTES);
    const result = tokenizeEdifact(tinyInterchanges(n), grammar);
    let records = 0;
    for (const _ of result.records) records++;
    expect(result.issues).toEqual([]);
    expect(records).toBe(3 * n);
    expect(result.interchanges).toHaveLength(n);
    expect(result.messages).toHaveLength(n);
    let wrong = 0;
    result.interchanges?.forEach((ic, i) => {
      const ids = tinyIds(i);
      const start = i * TINY_BYTES;
      const doc = ic.documents[0];
      const ok =
        ic.range.start === start &&
        ic.range.end === start + TINY_BYTES &&
        ic.edifact.reference === ids.reference &&
        ic.edifact.sender.id === ids.sender &&
        ic.edifact.sender.qualifier === '14' &&
        ic.edifact.recipient.id === 'RECEIVER1' &&
        ic.edifact.recipient.qualifier === 'ZZ' &&
        ic.edifact.syntaxIdentifier === 'UNOC' &&
        ic.edifact.testIndicator === false &&
        ic.documents.length === 1 &&
        doc?.reference === ids.message &&
        doc.messageType === 'ORDERS' &&
        doc.range.start > start &&
        doc.range.end < start + TINY_BYTES &&
        result.messages[i]?.reference === ids.message;
      if (!ok) wrong++;
    });
    expect(wrong).toBe(0);
  });

  it('REQ-GRM-007 a parse of tiny interchanges gives each tree its boundary', () => {
    const parsed = parseEdifactInterchange(tinyInterchanges(50), grammar);
    expect(parsed.documents).toHaveLength(50);
    expect(parsed.documents.map((d) => d.boundary?.reference)).toEqual(
      Array.from({ length: 50 }, (_, i) => tinyIds(i).message),
    );
  });
});

describe('WP-117 budget backstop', () => {
  /** The shortest UNB the envelope pass accepts without an issue: 22 bytes. */
  const TINY_UNB = "UNB+UNOC:3+S+R+1:1+1'";

  // 60,000 interchanges and as many issues: about 1 s here, more on a loaded machine or in CI.
  it('REQ-GRM-004 Q-198 empty interchanges past the budget stop with one PARSE_SYNTAX error kept past the issue limit, checked to the end', {
    timeout: 60_000,
  }, () => {
    const n = 60_000;
    // Every UNZ counts one message too many: one ENVELOPE_INVALID issue per interchange.
    const result = tokenizeEdifact(latin1(`${TINY_UNB}UNZ+1+1'`.repeat(n)), grammar);
    const budget = result.issues.filter((i) => budgetIssue.test(i.message));
    expect(budget).toHaveLength(1);
    expect(budget[0]?.code).toBe('PARSE_SYNTAX');
    expect(result.interchanges?.length).toBeLessThan(n);
    expect(result.issues).toHaveLength(MAX_EDIFACT_ISSUES + 2);
    expect(result.issues.at(-2)).toBe(budget[0]);
    // The summary counts every interchange's count issue: all were checked to the end.
    expect(result.issues.at(-1)?.message).toBe(
      `${n - MAX_EDIFACT_ISSUES} further issues were suppressed after the first ${MAX_EDIFACT_ISSUES}`,
    );
  });

  it('REQ-GRM-007 REQ-GRM-004 counts and references are checked for every entry with segment and offset', () => {
    const unit = (i: number) =>
      `${TINY_UNB.replace("+1'", `+R${i}'`)}UNG+O+G+R+1:1+G${i}'UNH+M${i}+ORDERS'UNT+3+M${i}'UNE+2+X'UNZ+1+R${i + 1}'`;
    const units = Array.from({ length: 3 }, (_, i) => unit(i));
    const result = tokenizeEdifact(latin1(units.join('')), grammar);
    const issues = envelopeIssues(result.issues);
    // Per unit: UNT count, UNE count, UNE reference, UNZ reference.
    expect(issues.map((i) => i.recordId)).toEqual(
      Array.from({ length: 3 }, () => ['UNT', 'UNE', 'UNE', 'UNZ']).flat(),
    );
    let at = 0;
    units.forEach((u, k) => {
      const segment = (n: number) => k * 6 + n;
      const offset = (tag: string) => at + u.indexOf(`${tag}+`);
      expect(issues.slice(k * 4, k * 4 + 4).map((i) => [i.segment, i.offset])).toEqual([
        [segment(4), offset('UNT')],
        [segment(5), offset('UNE')],
        [segment(5), offset('UNE')],
        [segment(6), offset('UNZ')],
      ]);
      at += u.length;
    });
  });
});

describe('WP-117 copying envelope lists', () => {
  const UNB = "UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1'";
  const input = () =>
    latin1(
      `${UNB}UNG+ORDERS+G:14+R:ZZ+261221:1200+GR1'UNH+1+ORDERS:D:96A:UN'BGM+220+PO-1+9'UNT+3+1'UNE+1+GR1'UNZ+1+REF1'`,
    );

  it('REQ-GRM-007 WP-117 envelope lists are not structured-cloneable; the documented copy is', () => {
    const result = tokenizeEdifact(input(), grammar);
    const ic = result.interchanges?.[0] as EdifactInterchangeInfo;
    // As documented on EdifactTokenizeResult: the views throw, nested lists included.
    for (const list of [result.interchanges, result.messages, ic.documents, ic.groups]) {
      expect(() => structuredClone(list)).toThrow(/could not be cloned/);
    }
    expect(() => structuredClone(ic.edifact.groups)).toThrow(/could not be cloned/);
    const interchanges = snapshotEdifactEnvelope(result.interchanges);
    const messages = snapshotEdifactEnvelope(result.messages);
    expect(interchanges).toEqual(result.interchanges);
    expect(messages).toEqual(result.messages);
    expect(JSON.stringify(interchanges)).toBe(JSON.stringify(result.interchanges));
    // Plain values: cloneable, and an equal clone.
    expect(structuredClone(interchanges)).toEqual(interchanges);
    expect(structuredClone(messages)).toEqual(messages);
    expect(Object.getOwnPropertyDescriptor(interchanges?.[0], 'header')).toHaveProperty('value');
  });

  it('REQ-GRM-007 WP-117 a snapshot no longer reads the input; the views do', () => {
    const bytes = input();
    const result = tokenizeEdifact(bytes, grammar);
    const copy = snapshotEdifactEnvelope(result.interchanges);
    bytes.fill(0x41);
    expect(copy?.[0]?.edifact.sender).toEqual({ id: 'SENDER1', qualifier: '14' });
    expect(copy?.[0]?.documents[0]?.reference).toBe('1');
    // The documented hazard: the views read the changed input again.
    expect(result.interchanges?.[0]?.edifact.sender).not.toEqual({
      id: 'SENDER1',
      qualifier: '14',
    });
  });

  it('REQ-GRM-007 WP-117 a snapshot of a whole tokenize result keeps its records generator', () => {
    const result = tokenizeEdifact(input(), grammar);
    const copy = snapshotEdifactEnvelope(result);
    // Envelope data is copied; the records generator is the same, live object, not `{}`.
    expect(copy.records).toBe(result.records);
    expect(copy.interchanges).toEqual(result.interchanges);
    expect(copy.messages).toEqual(result.messages);
    expect(copy.issues).toEqual(result.issues);
    expect(() => structuredClone(copy.interchanges)).not.toThrow();
    const expected = [...tokenizeEdifact(input(), grammar).records];
    expect([...copy.records]).toEqual(expected);
    expect(expected.map((r) => r.id)).toEqual(['UNH', 'BGM', 'UNT']);
  });

  it('REQ-GRM-007 WP-117 a snapshot of a stream keeps its documents generator', () => {
    const stream = streamEdifactInterchange(input(), grammar);
    const copy = snapshotEdifactEnvelope(stream);
    expect(copy.documents).toBe(stream.documents);
    expect(copy.interchanges).toEqual(stream.interchanges);
    const documents = [...copy.documents];
    expect(documents).toHaveLength(1);
    expect(documents[0]?.boundary).toMatchObject({ reference: '1', group: 0 });
  });

  it('REQ-GRM-007 WP-117 a snapshot leaves values that are not plain data as they are', () => {
    const bytes = new Uint8Array([1, 2]);
    const map = new Map([['a', 1]]);
    const set = new Set([1]);
    class Box {
      readonly v = 1;
    }
    const box = new Box();
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: [1] });
    const copy = snapshotEdifactEnvelope({ bytes, map, set, box, nullProto, list: [{ a: 1 }] });
    expect(copy.bytes).toBe(bytes);
    expect(copy.map).toBe(map);
    expect(copy.set).toBe(set);
    expect(copy.box).toBe(box);
    expect(copy.nullProto).not.toBe(nullProto);
    expect(copy.nullProto).toEqual({ a: [1] });
    expect(copy.list).toEqual([{ a: 1 }]);
  });
});
