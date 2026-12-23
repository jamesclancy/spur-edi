// WP-120 (CR-028): the X12 reader checks each ST01 against the grammar's
// `syntax.transactionSetId`, at the `codes` strictness. The demo set (ST01 ZZ1) and every body
// segment are invented (REQ-GRM-012, ADR-012).
import type { GrammarDocument, StrictnessLevel } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import {
  CodecRegistry,
  createIssue,
  ISSUE_KINDS,
  type Issue,
  parseDocument,
  scanX12Envelope,
  tokenizeX12,
  x12Codec,
} from '../src/index.ts';
import { demoDoc, demoGrammar } from './x12-grammar.ts';
import { demoInterchange } from './x12-interchange.ts';

const enc = new TextEncoder();
const registry = new CodecRegistry().register(x12Codec);

/** The demo sample with its `codes` strictness and transaction set id changed. */
function grammarWith(codes: StrictnessLevel, transactionSetId?: string): GrammarDocument {
  const doc = structuredClone(demoDoc);
  const syntax = doc.syntax ?? {};
  syntax.strictness = { ...syntax.strictness, codes };
  if (transactionSetId === undefined) delete syntax.transactionSetId;
  else syntax.transactionSetId = transactionSetId;
  doc.syntax = syntax;
  return doc;
}

/** Three sets in one group; the second one's ST01 is `st01`. */
function secondSetWrong(st01: string): string {
  const text = demoInterchange([[1, 2, 3]]);
  const second = text.indexOf('ST*ZZ1*0002');
  return `${text.slice(0, second)}ST*${st01}*0002${text.slice(second + 'ST*ZZ1*0002'.length)}`;
}

const setIdIssues = (issues: readonly Issue[]): Issue[] =>
  issues.filter((i) => i.kind === 'envelope.transactionSetMismatch');

describe('WP-120 AC5 ST01 checked against syntax.transactionSetId (CR-028)', () => {
  it('AC5 CR-028 the x12 sample sets transactionSetId ZZ1, so its own interchanges pass', () => {
    expect(demoDoc.syntax?.transactionSetId).toBe('ZZ1');
    const result = tokenizeX12(enc.encode(demoInterchange([[1, 2], [3]])), demoDoc);
    expect(setIdIssues(result.issues)).toEqual([]);
  });

  for (const [codes, severity] of [
    ['error', 'error'],
    ['warn', 'warning'],
  ] as const) {
    it(`AC5 REQ-GRM-005 a wrong ST01 in the second set is PARSE_STRUCTURE ${severity} on that set only (codes ${codes})`, () => {
      const text = secondSetWrong('ZZ9');
      const result = tokenizeX12(enc.encode(text), grammarWith(codes, 'ZZ1'));
      const records = [...result.records];
      const documents = result.interchanges[0]?.documents ?? [];
      expect(documents).toHaveLength(3);
      const offset = text.indexOf('ST*ZZ9*0002');
      expect(setIdIssues(result.issues)).toEqual([
        {
          code: 'PARSE_STRUCTURE',
          severity,
          kind: 'envelope.transactionSetMismatch',
          message: 'Transaction set id ST01 does not match the grammar transaction set id ZZ1',
          recordId: 'ST',
          nodePath: 'ST[2]',
          segment: 8,
          offset,
        },
      ]);
      // The issue sits in the second set's byte range, not in the first or third.
      const [first, second, third] = documents.map((d) => d.range);
      expect(offset).toBeGreaterThanOrEqual(second?.start ?? Infinity);
      expect(offset).toBeLessThan(second?.end ?? -1);
      expect(offset).toBeGreaterThanOrEqual(first?.end ?? Infinity);
      expect(offset).toBeLessThan(third?.start ?? -1);
      // The issue is the only one: every set, the wrong one included, is still tokenized.
      expect(result.issues).toHaveLength(1);
      expect(records.filter((r) => r.id === 'ZHD')).toHaveLength(3);
    });
  }

  it('AC5 REQ-GRM-005 parseDocument reports the mismatch with the grammar severity', () => {
    const text = secondSetWrong('ZZ9');
    const strict = demoGrammar((doc) => grammarWith('error', doc.syntax?.transactionSetId));
    const lenient = demoGrammar((doc) => grammarWith('warn', doc.syntax?.transactionSetId));
    const severities = (g: typeof strict) =>
      setIdIssues(parseDocument(enc.encode(text), g, { registry }).issues).map((i) => i.severity);
    expect(severities(strict)).toEqual(['error']);
    expect(severities(lenient)).toEqual(['warning']);
  });

  it('AC5 REQ-GRM-005 each mismatching set is reported once, with its own segment and offset', () => {
    let text = demoInterchange([[1, 2, 3]]);
    text = text.replace('ST*ZZ1*0001', 'ST*ZZ8*0001').replace('ST*ZZ1*0003', 'ST**0003');
    const issues = setIdIssues(tokenizeX12(enc.encode(text), grammarWith('error', 'ZZ1')).issues);
    expect(issues.map((i) => [i.nodePath, i.offset])).toEqual([
      ['ST[1]', text.indexOf('ST*ZZ8*0001')],
      ['ST[3]', text.indexOf('ST**0003')],
    ]);
  });

  it('AC5 CR-028 a grammar without transactionSetId performs no check', () => {
    const text = secondSetWrong('ZZ9');
    for (const codes of ['error', 'warn'] as const) {
      const result = tokenizeX12(enc.encode(text), grammarWith(codes));
      expect(result.issues).toEqual([]);
    }
  });

  it('AC5 CR-028 the envelope scan performs no check', () => {
    const interchanges = scanX12Envelope(enc.encode(secondSetWrong('ZZ9')));
    expect(interchanges[0]?.documents.map((d) => d.messageType)).toEqual(['ZZ1', 'ZZ9', 'ZZ1']);
  });

  it('AC5 REQ-CON-004 the issue kind follows codes strictness and names no input value', () => {
    expect(ISSUE_KINDS['envelope.transactionSetMismatch']).toMatchObject({
      code: 'PARSE_STRUCTURE',
      strictness: 'codes',
      subject: 'record',
    });
    const issue = createIssue(
      'envelope.transactionSetMismatch',
      { recordId: 'ST', transactionSetId: 'ZZ1' },
      { nodePath: 'ST[1]' },
      { grammar: { syntax: { strictness: { codes: 'warn' } } } },
    );
    expect(issue.severity).toBe('warning');
    expect(issue.message).not.toContain('ZZ9');
  });
});
