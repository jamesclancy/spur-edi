import type { ErrorCode, ErrorSeverity } from '@spur/domain';
import type { IssueKind } from './catalogue.ts';

/**
 * One problem found while parsing, validating or serializing a document (REQ-GRM-004). Locations
 * a step cannot know are left unset: trees built by mappings have no segment number or byte
 * offset (Q-034). `message` is safe to show and log: it never holds field values.
 */
export interface Issue {
  /** A code from the error catalogue, for example `PARSE_STRUCTURE`. */
  readonly code: ErrorCode;
  /** Strictness settings decide error versus warning. */
  readonly severity: ErrorSeverity;
  /** The catalogue entry the issue was built from, when it came from one (WP-110). */
  readonly kind?: IssueKind;
  readonly message: string;
  /** The record id the issue is about. */
  readonly recordId?: string;
  /** Node path from the root, for example `SG25[3]/QTY[1]`. */
  readonly nodePath?: string;
  /** Field address, for example `C002.1001`. */
  readonly field?: string;
  /** 1-based segment number (EDI) or line number (CSV, fixed) in the source. */
  readonly segment?: number;
  /** 0-based byte offset in the source. */
  readonly offset?: number;
}

/** True when any issue is an error. */
export const hasErrors = (issues: Iterable<Issue>): boolean => {
  for (const issue of issues) if (issue.severity === 'error') return true;
  return false;
};
