// Limits for reading a UN/EDIFACT directory download in the browser (WP-917, REQ-CON-003). Every
// limit is checked against the sizes an archive declares before anything is decompressed, and the
// inflater then stops as soon as an entry would pass its declared size, so a lying header cannot
// make the work exceed a limit either. A whole published directory download unpacks to tens of megabytes.
import { SpurError } from '@spur/domain';

/** Total bytes the read may decompress, nested archives and their members together. */
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
/** Bytes one picked file or one archive entry may hold, uncompressed. */
export const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
/** Archive entries the read may list, over every archive it opens. */
export const MAX_ENTRIES = 5_000;
/** How deep archives may nest: a picked zip is depth 1, a zip inside it depth 2. */
export const MAX_NESTING_DEPTH = 3;
/** Uncompressed to compressed size above which an entry is taken for a zip bomb. */
export const MAX_COMPRESSION_RATIO = 100;
/** Entries smaller than this skip the ratio check: tiny texts of blanks compress very well. */
export const RATIO_FLOOR_BYTES = 1024 * 1024;

export interface ReadLimits {
  totalBytes: number;
  entryBytes: number;
  entries: number;
  depth: number;
  ratio: number;
  ratioFloor: number;
}

export const DEFAULT_LIMITS: Readonly<ReadLimits> = Object.freeze({
  totalBytes: MAX_TOTAL_BYTES,
  entryBytes: MAX_ENTRY_BYTES,
  entries: MAX_ENTRIES,
  depth: MAX_NESTING_DEPTH,
  ratio: MAX_COMPRESSION_RATIO,
  ratioFloor: RATIO_FLOOR_BYTES,
});

/** Why a read was refused. */
export type RefusalReason =
  | 'total-bytes'
  | 'entry-bytes'
  | 'entries'
  | 'depth'
  | 'ratio'
  | 'not-a-zip'
  | 'corrupt'
  | 'unsupported'
  | 'exe-without-zip'
  /** Discovery's refusals that no choice settles (WP-920). */
  | 'duplicate-name'
  | 'release-mismatch'
  | 'choice-not-found'
  | 'all-skipped'
  | 'parse-failed';

/** Reasons the reader itself throws through `refuse`, as opposed to discovery's details. */
const READER_REASONS: ReadonlySet<string> = new Set<RefusalReason>([
  'total-bytes',
  'entry-bytes',
  'entries',
  'depth',
  'ratio',
  'not-a-zip',
  'corrupt',
  'unsupported',
  'exe-without-zip',
]);

const LIMIT_REASONS: ReadonlySet<RefusalReason> = new Set([
  'total-bytes',
  'entry-bytes',
  'entries',
  'depth',
  'ratio',
]);

/** Throws the typed refusal; `details.reason` carries the reason and `details.file` the file. */
export function refuse(reason: RefusalReason, message: string, file?: string): never {
  throw new SpurError(LIMIT_REASONS.has(reason) ? 'FILE_TOO_LARGE' : 'PARSE_STRUCTURE', message, {
    details: file === undefined ? { reason } : { reason, file },
  });
}

/** The refusal reason a SpurError from `refuse` carries, if any. */
export function refusalReason(error: unknown): RefusalReason | undefined {
  if (!(error instanceof SpurError)) return undefined;
  const reason = error.details?.reason;
  return typeof reason === 'string' && READER_REASONS.has(reason)
    ? (reason as RefusalReason)
    : undefined;
}

/** Running totals over one read, so nested archives share the same budget. */
export class Budget {
  private bytes = 0;
  private listed = 0;

  constructor(readonly limits: Readonly<ReadLimits>) {}

  /** Counts entries an archive declares, before its directory is parsed. */
  entries(count: number, file: string): void {
    this.listed += count;
    if (this.listed > this.limits.entries) {
      refuse('entries', `${file} holds more than ${this.limits.entries} entries in all`, file);
    }
  }

  /** Checks one entry's declared sizes and reserves its bytes, before it is decompressed. */
  reserve(size: number, compressed: number, file: string): void {
    if (size > this.limits.entryBytes) {
      refuse('entry-bytes', `${file} is larger than ${mib(this.limits.entryBytes)}`, file);
    }
    if (size >= this.limits.ratioFloor && size > compressed * this.limits.ratio) {
      refuse('ratio', `${file} expands more than ${this.limits.ratio} times: a zip bomb`, file);
    }
    this.bytes += size;
    if (this.bytes > this.limits.totalBytes) {
      refuse('total-bytes', `the files unpack to more than ${mib(this.limits.totalBytes)}`, file);
    }
  }
}

const mib = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MiB`;
