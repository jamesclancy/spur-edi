import { compileFieldAddress, compilePath } from '@spur/edi-core';

// Read tracking for the test bench's usage warnings (section 14, WP-205 part 2). Off unless the
// host asks for it in the run input (`trackReads`), so translate runs pay one `undefined` check
// per read. A read is recorded by structure path (`SG25/LIN`: record and group names, no indexes)
// and field address without repeats (`C212.7140`). A path filter reads its field on the step it
// filters. Only the input document is tracked.

/** Distinct reads one run records; past it the list is marked incomplete. */
export const MAX_TRACKED_READS = 4096;
/** Longest structure path recorded, in characters; a longer one is dropped and marked. */
export const MAX_READ_PATH = 1024;
/** Longest field address recorded, in characters. */
export const MAX_READ_FIELD = 256;

/** `[structurePath, fieldAddress]`. */
export type FieldRead = [path: string, field: string];

/** The reads of one run, as `RunResult.reads` carries them. */
export interface TrackedReads {
  reads: FieldRead[];
  /** Set when a read was dropped: over `MAX_TRACKED_READS` or too long. */
  incomplete?: true;
}

const join = (base: string, step: string): string => (base === '' ? step : `${base}/${step}`);

/** The address without repeats, or undefined when it is not a valid field address. */
function bareAddress(address: string): string | undefined {
  let parsed: ReturnType<typeof compileFieldAddress>;
  try {
    parsed = compileFieldAddress(address);
  } catch {
    return undefined;
  }
  return parsed.sub === undefined ? parsed.field : `${parsed.field}.${parsed.sub}`;
}

/** Collects the reads of one input document. */
export class ReadTracker {
  readonly #seen = new Set<string>();
  readonly #reads: FieldRead[] = [];
  #incomplete = false;

  #add(path: string, address: string): void {
    if (path.length > MAX_READ_PATH || address.length > MAX_READ_FIELD) {
      this.#incomplete = true;
      return;
    }
    const key = `${path}\u0000${address}`;
    if (this.#seen.has(key)) return;
    if (this.#reads.length >= MAX_TRACKED_READS) {
      this.#incomplete = true;
      return;
    }
    this.#seen.add(key);
    this.#reads.push([path, address]);
  }

  /** A field read on the nodes at structure path `path`; an invalid address is skipped. */
  field(path: string, address: string): void {
    const bare = bareAddress(address);
    if (bare !== undefined) this.#add(path, bare);
  }

  /**
   * Records the filter reads of `relPath` from the node at `base` and returns the structure path
   * of the nodes it selects. The path is already valid.
   */
  path(base: string, relPath: string): string {
    let at = base;
    for (const step of compilePath(relPath).steps) {
      at = join(at, step.name);
      for (const filter of step.filters) {
        const a = filter.address;
        this.#add(at, a.sub === undefined ? a.field : `${a.field}.${a.sub}`);
      }
    }
    return at;
  }

  result(): TrackedReads {
    return this.#incomplete ? { reads: this.#reads, incomplete: true } : { reads: this.#reads };
  }
}
