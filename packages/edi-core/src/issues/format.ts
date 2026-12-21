import { ERROR_CATALOGUE } from '@spur/domain';
import type { Issue } from './issue.ts';

/** An issue laid out for the UI: the message, where it is, and the code's help text. */
export interface IssueView {
  readonly severity: Issue['severity'];
  readonly code: Issue['code'];
  readonly message: string;
  /** For example `SG25[3]/QTY[1] C186.6060, segment 12, byte 340`; empty when nothing is known. */
  readonly location: string;
  /** Help text for the code from the error catalogue (REQ-ENG-007). */
  readonly help: string;
}

/** Location part of an issue, from its structured fields only. */
export function formatIssueLocation(issue: Issue): string {
  const parts: string[] = [];
  const where = [issue.nodePath ?? issue.recordId, issue.field].filter(
    (part): part is string => part !== undefined && part !== '',
  );
  if (where.length > 0) parts.push(where.join(' '));
  if (issue.segment !== undefined) parts.push(`segment ${issue.segment}`);
  if (issue.offset !== undefined) parts.push(`byte ${issue.offset}`);
  return parts.join(', ');
}

/**
 * One line for logs and lists: `error FIELD_INVALID: <message> (at <location>)`. Built from the
 * issue's structured fields, so it holds no more than the message does: never a field value.
 */
export function formatIssue(issue: Issue): string {
  const location = formatIssueLocation(issue);
  const head = `${issue.severity} ${issue.code}: ${issue.message}`;
  return location === '' ? head : `${head} (at ${location})`;
}

/** The issue as the UI shows it. */
export function describeIssue(issue: Issue): IssueView {
  return {
    severity: issue.severity,
    code: issue.code,
    message: issue.message,
    location: formatIssueLocation(issue),
    help: ERROR_CATALOGUE[issue.code].help,
  };
}
