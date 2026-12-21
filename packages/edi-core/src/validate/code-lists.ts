// Code lists reach workers inside the config snapshot (REQ-CL-003), so the validator takes an
// injected lookup instead of loading them itself (REQ-CL-002).

/** The codes of one code list. */
export interface CodeListMembership {
  has(code: string): boolean;
}

/** Finds a code list by the id a grammar field's `codes` names; `undefined` when not configured. */
export type CodeListLookup = (codeList: string) => CodeListMembership | undefined;

/** The part of a compiled code list (`CompiledCodeList` in `@spur/ports`) the lookup needs. */
export interface CodeListSource {
  /** The key grammars reference, for example `edifact_1001`. */
  readonly code: string;
  /** Entries by code value. */
  readonly entries: Readonly<Record<string, unknown>>;
}

/** A lookup over the code lists of a config snapshot, keyed by their `code`. */
export function codeListLookup(lists: Iterable<CodeListSource>): CodeListLookup {
  const byCode = new Map<string, CodeListMembership>();
  for (const list of lists) {
    const entries = list.entries;
    byCode.set(list.code, { has: (code) => Object.hasOwn(entries, code) });
  }
  return (codeList) => byCode.get(codeList);
}

/** A lookup with no code lists: every field with `codes` reports `codeList.missing`. */
export const NO_CODE_LISTS: CodeListLookup = () => undefined;
