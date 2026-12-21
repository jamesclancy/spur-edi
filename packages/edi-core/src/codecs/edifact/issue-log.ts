// Bounds the issue list on untrusted input (REQ-GRM-004, REQ-GRM-005): the scanner, envelope
// checker and record mapper report through one log that keeps the first MAX_EDIFACT_ISSUES issues
// and folds the rest into one closing summary with the worst suppressed severity, as the XML
// tokenizer does, so a hostile file cannot grow the list without bound and an error is never hidden.
import type { ErrorCode, ErrorSeverity } from '@spur/domain';
import type { Issue } from '../../issues/index.ts';

/** Most issues one tokenize keeps before the summary. */
export const MAX_EDIFACT_ISSUES = 1000;

interface Summary {
  code: ErrorCode;
  severity: ErrorSeverity;
  message: string;
  segment?: number;
  offset?: number;
}

export class IssueLog {
  /** The kept issues, then the summary once anything was suppressed. */
  readonly issues: Issue[];
  readonly #max: number;
  #suppressed = 0;
  #summary: Summary | undefined;

  constructor(issues: Issue[] = [], max = MAX_EDIFACT_ISSUES) {
    this.issues = issues;
    this.#max = max;
  }

  /**
   * Keeps `issue` even past the limit, before the summary: for the one issue that says why reading
   * stopped, which must never be suppressed.
   */
  keep(issue: Issue): void {
    if (this.#summary === undefined) this.issues.push(issue);
    else this.issues.splice(this.issues.length - 1, 0, issue);
  }

  push(issue: Issue): void {
    if (this.#summary === undefined && this.issues.length < this.#max) {
      this.issues.push(issue);
      return;
    }
    this.#suppressed++;
    let summary = this.#summary;
    if (summary === undefined) {
      // The summary takes the code and location of the first suppressed issue.
      summary = {
        code: issue.code,
        severity: issue.severity,
        message: '',
        ...(issue.segment === undefined ? {} : { segment: issue.segment }),
        ...(issue.offset === undefined ? {} : { offset: issue.offset }),
      };
      this.#summary = summary;
      this.issues.push(summary);
    } else if (issue.severity === 'error') {
      summary.severity = 'error';
    }
    summary.message = `${this.#suppressed} further issues were suppressed after the first ${this.#max}`;
  }
}
