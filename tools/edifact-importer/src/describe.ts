/** REQ-GRM-015: grammar descriptions are Markdown up to 4,000 characters. */
export const MAX_DESCRIPTION = 4000;

export interface CutEntry {
  /** Directory entry kind: message, group, segment, composite, element or code. */
  kind: string;
  id: string;
  /** Length of the directory text before the cut. */
  length: number;
}

/**
 * Cuts text longer than `limit` at the last sentence end (`.`, `?` or `!` followed by a blank or
 * a paragraph break) that fits; with no sentence end, at the last blank that fits.
 */
export function cutAtSentence(text: string, limit = MAX_DESCRIPTION): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit + 1);
  let end = -1;
  for (const match of head.matchAll(/[.?!](?=\s)/g)) {
    if (match.index < limit) end = match.index + 1;
  }
  if (end > 0) return text.slice(0, end);
  const blank = head.lastIndexOf(' ');
  return text.slice(0, blank > 0 ? blank : limit).trimEnd();
}

/** Collects the entries whose text was cut, once per directory entry. */
export class Describer {
  readonly #cut = new Map<string, CutEntry>();
  readonly #limit: number;

  constructor(limit = MAX_DESCRIPTION) {
    this.#limit = limit;
  }

  describe(kind: string, id: string, text: string | undefined): string | undefined {
    if (text === undefined || text === '') return undefined;
    const out = cutAtSentence(text, this.#limit);
    if (out.length < text.length) this.#cut.set(`${kind}:${id}`, { kind, id, length: text.length });
    return out;
  }

  /** Sorted by kind, then id, so the manifest is stable. */
  cut(): CutEntry[] {
    return [...this.#cut.values()].sort((a, b) =>
      a.kind === b.kind ? (a.id < b.id ? -1 : 1) : a.kind < b.kind ? -1 : 1,
    );
  }
}
