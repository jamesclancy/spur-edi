// Bounds the issue list of every codec (REQ-GRM-004 as amended by Q-183, REQ-GRM-005): a parse or
// write keeps the first MAX_CODEC_ISSUES issues and folds the rest into one closing summary with
// the worst suppressed severity, so a hostile file cannot grow the list without bound and an
// error is never hidden. The issue that stops reading is always kept, past the limit too.
import type { ErrorCode, ErrorSeverity } from '@spur/domain';
import type { Issue } from '../issues/index.ts';

/** Most issues one tokenize or write keeps before the summary (Q-183). */
export const MAX_CODEC_ISSUES = 1000;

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

  constructor(issues: Issue[] = [], max = MAX_CODEC_ISSUES) {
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
