import type { Issue } from '@spur/edi-core';
import type { ArtifactBlobRef, ArtifactError } from '@spur/ports';

/** Error details over this size do not go on the item (REQ-TRK-004). */
export const MAX_DETAILS_BYTES = 4096;

/** Most issues kept in an error's details, as each codec keeps (REQ-GRM-004). */
const MAX_DETAIL_ISSUES = 1000;

/**
 * An error-severity issue as artifact error details carry it. For a document, `segment` and
 * `offset` count from the start of the document; for a file, from the start of the file.
 */
export interface IssueDetail {
  code: string;
  message: string;
  recordId?: string;
  /** Node path, for example `SG25[3]/QTY[1]`. */
  path?: string;
  field?: string;
  segment?: number;
  offset?: number;
}

export interface IssueDetails extends Record<string, unknown> {
  issues: IssueDetail[];
  issueCount: number;
}

export interface IssueError {
  readonly error: ArtifactError & { details: IssueDetails };
  /** The details do not fit on the item: store them and call `withDetailsRef`. */
  readonly oversize: boolean;
}

const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/**
 * The artifact error for a list of issues, or undefined when none has error severity. `extra` goes
 * into the details, and stays on the item when the issues are stored elsewhere.
 */
export function issueError(
  issues: readonly Issue[],
  extra: Record<string, unknown> = {},
): IssueError | undefined {
  const errors = issues.filter((i) => i.severity === 'error');
  const [first] = errors;
  if (first === undefined) return undefined;
  const details: IssueDetails = {
    ...extra,
    issueCount: errors.length,
    issues: errors.slice(0, MAX_DETAIL_ISSUES).map(
      (i) =>
        defined({
          code: i.code,
          message: i.message,
          recordId: i.recordId,
          path: i.nodePath,
          field: i.field,
          segment: i.segment,
          offset: i.offset,
        }) as IssueDetail,
    ),
  };
  return {
    error: { code: first.code, message: first.message, details },
    oversize: Buffer.byteLength(JSON.stringify(details)) > MAX_DETAILS_BYTES,
  };
}

/** The error with its first issue only and a pointer to all of them (`readCdxRecord`). */
export function withDetailsRef(
  { code, message, details }: IssueError['error'],
  ref: ArtifactBlobRef,
): ArtifactError {
  return {
    code,
    message,
    details: { ...details, issues: details.issues.slice(0, 1), ref },
  };
}
