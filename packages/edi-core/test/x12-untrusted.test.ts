// Hostile and large X12 input (WP-109 review): bad segments must be skipped without recursion,
// issues must stay bounded, and records must stream so memory stays proportional to the input.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { GrammarDocument } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import {
  createCodecRegistry,
  type Issue,
  MAX_X12_ISSUES,
  parseDocument,
  tokenizeX12,
} from '../src/index.ts';
import { demoDoc, demoGrammar } from './x12-grammar.ts';
import { demoBody, isa } from './x12-interchange.ts';

const enc = new TextEncoder();
const HEAD = `${isa()}GS*ZZ*DEMOAPP*PARTNERAPP*20261221*1200*1*X*005010~ST*ZZ1*0001~`;
const BAD = 100_000;

/** Latin-1 bytes of `text`, so a character above U+007F is one byte that X12-BASIC rejects. */
const latin1 = (text: string): Uint8Array => Uint8Array.from([...text].map((c) => c.charCodeAt(0)));

const basicDoc: GrammarDocument = {
  ...demoDoc,
  syntax: { ...demoDoc.syntax, charset: 'X12-BASIC' },
};

/** Counts records by draining the lazy iterable without keeping them. */
function drain(records: Iterable<unknown>): number {
  let count = 0;
  for (const _ of records) count++;
  return count;
}

function expectBounded(issues: readonly Issue[], message: RegExp): void {
  expect(issues.length).toBeLessThanOrEqual(MAX_X12_ISSUES + 1);
  expect(issues[0]).toMatchObject({
    code: 'PARSE_SYNTAX',
    message: expect.stringMatching(message),
  });
  expect(issues.at(-1)).toMatchObject({
    severity: 'error',
    message: expect.stringMatching(/further issues were suppressed/),
  });
}

describe('X12 codec: untrusted input (WP-109)', () => {
  it(`untrusted input: REQ-GRM-004 ${BAD} consecutive segments with a bad id do not throw`, () => {
    const input = enc.encode(`${HEAD}${'!!~'.repeat(BAD)}`);
    const result = tokenizeX12(input, demoDoc);
    expect(() => drain(result.records)).not.toThrow();
    expectBounded(result.issues, /does not start with a valid segment id/);
  });

  it(`untrusted input: REQ-GRM-004 ${BAD} consecutive segments that fail to decode do not throw`, () => {
    const input = latin1(`${HEAD}${'Z\u00c9~'.repeat(BAD)}`);
    const result = tokenizeX12(input, basicDoc);
    expect(() => drain(result.records)).not.toThrow();
    expectBounded(result.issues, /is not valid X12-BASIC/);
  });

  it(`untrusted input: REQ-GRM-004 ${BAD} consecutive segments with an over-long element do not throw`, () => {
    // A lowered element limit keeps the input small; the skip path is the same as at the default.
    const input = enc.encode(`${HEAD}${'ZLN*123456789~'.repeat(BAD)}`);
    const result = tokenizeX12(input, demoDoc, { maxElementLength: 8 });
    expect(() => drain(result.records)).not.toThrow();
    expectBounded(result.issues, /has an element longer than 8 characters/);
  });

  it('untrusted input: REQ-GRM-004 limits can only be lowered', () => {
    const input = enc.encode(`${HEAD}ZLN*${'9'.repeat(20_000)}~`);
    const result = tokenizeX12(input, demoDoc, { maxElementLength: 1_000_000 });
    drain(result.records);
    expect(result.issues[0]?.message).toMatch(/longer than 16384 characters/);
  });

  it(`untrusted input: REQ-GRM-004 keeps ${MAX_X12_ISSUES} issues plus one summary with the worst severity and first position`, () => {
    const input = enc.encode(`${HEAD}${'!!~'.repeat(MAX_X12_ISSUES + 5)}`);
    const result = tokenizeX12(input, demoDoc);
    drain(result.records);
    expect(result.issues).toHaveLength(MAX_X12_ISSUES + 1);
    // 1,005 bad segments plus three envelope issues (no SE, GE or IEA): eight past the limit.
    const firstSuppressed = HEAD.length + 3 * MAX_X12_ISSUES;
    expect(result.issues.at(-1)).toEqual({
      code: 'PARSE_SYNTAX',
      severity: 'error',
      message: `8 further issues were suppressed after the first ${MAX_X12_ISSUES}, from segment ${MAX_X12_ISSUES + 4}, byte ${firstSuppressed}`,
      segment: MAX_X12_ISSUES + 4,
      offset: firstSuppressed,
    });
  });

  it('untrusted input: REQ-GRM-004 exactly the issue limit adds no summary', () => {
    // HEAD has no SE, GE or IEA, so the tokenizer adds three envelope issues at the end.
    const input = enc.encode(`${HEAD}${'!!~'.repeat(MAX_X12_ISSUES - 3)}`);
    const result = tokenizeX12(input, demoDoc);
    drain(result.records);
    expect(result.issues).toHaveLength(MAX_X12_ISSUES);
    expect(result.issues.at(-1)?.message).toBe('Interchange has no IEA trailer');
  });

  it('untrusted input: REQ-GRM-004 parseDocument survives 100,000 bad segments', () => {
    const input = enc.encode(`${HEAD}${'!!~'.repeat(BAD)}`);
    const parsed = parseDocument(input, demoGrammar(), { registry: createCodecRegistry() });
    expect(parsed.issues.length).toBeLessThan(MAX_X12_ISSUES + 50);
  });
});

/** A valid interchange of `sets` ZZ_DEMO_ORDER transaction sets with `lines` ZLN segments each. */
function bigInterchange(sets: number, lines: number): string {
  const parts: string[] = [HEAD.slice(0, HEAD.indexOf('ST*'))];
  for (let n = 1; n <= sets; n++) {
    const control = String(n).padStart(4, '0');
    const [zhd, zln, ztt] = demoBody(n) as [string, string, string];
    parts.push(
      `ST*ZZ1*${control}~${zhd}~${`${zln}~`.repeat(lines)}${ztt}~SE*${lines + 4}*${control}~`,
    );
  }
  parts.push(`GE*${sets}*1~IEA*1*000000001~`);
  return parts.join('');
}

/** `gc()` without `--expose-gc` (REQ-GRM-005 memory test). */
function collector(): () => void {
  setFlagsFromString('--expose-gc');
  return runInNewContext('gc') as () => void;
}

/** Heap plus memory outside it (array buffers and external strings). */
const live = (): number => {
  const m = process.memoryUsage();
  return m.heapUsed + m.external;
};

describe('X12 codec: streaming (WP-109)', () => {
  it('REQ-GRM-005 records are produced lazily, one segment at a time', () => {
    const text = bigInterchange(2, 3);
    const result = tokenizeX12(enc.encode(text), demoDoc);
    const iterator = result.records[Symbol.iterator]();
    expect(iterator.next().value).toMatchObject({ id: 'ISA', segment: 1 });
    expect(iterator.next().value).toMatchObject({ id: 'GS', segment: 2 });
    // Reading issues early tokenizes the rest; the records stay available, in order.
    expect(result.issues).toEqual([]);
    expect(result.interchanges[0]?.documents).toHaveLength(2);
    expect(iterator.next().value).toMatchObject({ id: 'ST', segment: 3 });
    expect(drain({ [Symbol.iterator]: () => iterator })).toBe(2 * 7 + 2 - 1);
  });

  it('REQ-GRM-005 tokenizing holds less than four times the input at its peak', () => {
    const gc = collector();
    // About 6.5 MB; the source text is dropped so only the bytes stay alive.
    const input = enc.encode(bigInterchange(4_000, 40));
    gc();
    const before = live();
    const result = tokenizeX12(input, demoDoc);
    // Live memory added by the tokenizer, sampled after a collection every 20,000 records.
    let added = 0;
    let count = 0;
    for (const _ of result.records) {
      if (++count % 20_000 === 0) {
        gc();
        added = Math.max(added, live() - before);
      }
    }
    gc();
    added = Math.max(added, live() - before);
    expect(result.issues).toEqual([]);
    expect(count).toBe(4_000 * 44 + 4);
    expect((input.length + added) / input.length).toBeLessThan(4);
  });
});
