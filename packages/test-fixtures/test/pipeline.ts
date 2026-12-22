// The full parse pipeline of the golden suites (WP-112): codec, structure, and the WP-110 field
// validator with the sample code list fixture. Every issue a suite produces must carry the
// REQ-GRM-004 fields WP-110 requires.
import {
  codeListLookup,
  createFieldValidator,
  type FieldValidator,
  ISSUE_KINDS,
  type Issue,
} from '@spur/edi-core';
import { expect } from 'vitest';
import { sampleCodeListSources } from '../src/index.ts';

const fieldValidator = createFieldValidator({
  codeLists: codeListLookup(sampleCodeListSources()),
});

// SPEC-Q-216: the X12 sample grammar declares ISA02/ISA04 as required, ISA06/ISA08 with 15
// characters and ISA10/GS05 with format HHMM (hour, month), while the X12 codec reads the
// fixed-width ISA values trimmed (blank ones absent). Until Q-216 is answered, field issues on the
// ISA and GS envelope segments are left out; every other record is validated.
const X12_ENVELOPE_FIELD_EXEMPT = new Set(['ISA', 'GS']);

/** The WP-110 validator with the sample code list fixture (and the Q-216 exemption). */
export const validateFields: FieldValidator = (tree, grammar, context) =>
  fieldValidator(tree, grammar, context).filter(
    (issue) =>
      !(
        grammar.grammar.editype === 'x12' &&
        X12_ENVELOPE_FIELD_EXEMPT.has(issue.recordId ?? '') &&
        issue.kind?.startsWith('field.')
      ),
  );

/**
 * REQ-GRM-004 under WP-110's rules: every issue has a code, severity and message, and says where
 * it is. A catalogue issue carries record id and node path, plus the field address when it is
 * about a field; a codec issue without a record (`PARSE_SYNTAX`) carries a segment or byte offset.
 */
export function missingIssueFields(issue: Issue): string[] {
  const missing: string[] = (['code', 'severity', 'message'] as const).filter((key) => !issue[key]);
  if (issue.kind !== undefined) {
    if (issue.recordId === undefined) missing.push('recordId');
    if (issue.nodePath === undefined) missing.push('nodePath');
    if (ISSUE_KINDS[issue.kind].subject === 'field' && issue.field === undefined) {
      missing.push('field');
    }
  } else if (
    issue.recordId === undefined &&
    issue.nodePath === undefined &&
    issue.segment === undefined &&
    issue.offset === undefined
  ) {
    missing.push('location');
  }
  return missing;
}

/** AC6: fails when an issue lacks a REQ-GRM-004 field; returns the issues for the golden file. */
export function checkedIssues(issues: readonly Issue[]): Issue[] {
  for (const issue of issues) {
    expect(missingIssueFields(issue), `REQ-GRM-004 fields of ${issue.message}`).toEqual([]);
  }
  return [...issues];
}
