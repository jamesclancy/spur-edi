// TRADACOMS file groups (WP-703b, Q-895 option A). The outbound documents one translation of one
// input document produces form a file group per receiving partner and test flag; each group is one
// TRADACOMS file: the header message, the details in output index order, then the trailers in the
// order the profile lists them. The envelope step and the flush both split documents with
// `fileGroups`; the envelope step orders and checks a group with `orderFile`, and the order it
// finds travels with each merged member to the flush.

/** The profile's `file` setting: which message types open and close a file. */
export interface FileSetting {
  readonly header?: string | undefined;
  readonly trailers?: readonly string[] | undefined;
}

export type FileRole = 'header' | 'detail' | 'trailer';

/** Why a group is not a complete file, naming the message type. */
export interface FileProblem {
  readonly messageType: string;
  readonly problem: 'missing' | 'repeated';
}

export interface FileMember<T> {
  readonly item: T;
  readonly role: FileRole;
  /** The place among the group's documents as given (the translate stage's output order). */
  readonly index: number;
  /** The place in the written file. */
  readonly order: number;
}

/** Items split by `keyOf`, groups in order of first appearance, each keeping the items' order. */
export function fileGroups<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): Array<{ key: string; items: T[] }> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  return [...groups].map(([key, grouped]) => ({ key, items: grouped }));
}

/**
 * The group in file order with each member's role, and the first problem when the profile sets
 * `file` (Q-895 point 6): no header when one is named, a second header, or a named trailer that is
 * missing or appears twice. Without a `file` setting every member is a detail, in the given order.
 */
export function orderFile<T>(
  items: readonly T[],
  typeOf: (item: T) => string,
  file: FileSetting | undefined,
): { members: FileMember<T>[]; problem?: FileProblem } {
  const trailers = file?.trailers ?? [];
  const rank = (type: string): number => {
    if (file?.header !== undefined && type === file.header) return 0;
    const at = trailers.indexOf(type);
    return at < 0 ? 1 : 2 + at;
  };
  const roleOf = (r: number): FileRole => (r === 0 ? 'header' : r === 1 ? 'detail' : 'trailer');
  const sorted = items
    .map((item, index) => ({ item, index, rank: rank(typeOf(item)) }))
    // Array sort is stable, so equal ranks keep output order.
    .sort((a, b) => a.rank - b.rank);
  const members = sorted.map(({ item, index, rank: r }, order) => ({
    item,
    role: roleOf(r),
    index,
    order,
  }));
  const problem = file === undefined ? undefined : problemOf(items.map(typeOf), file);
  return problem === undefined ? { members } : { members, problem };
}

function problemOf(types: readonly string[], { header, trailers = [] }: FileSetting) {
  const count = (type: string): number => types.filter((t) => t === type).length;
  for (const type of header === undefined ? trailers : [header, ...trailers]) {
    const n = count(type);
    if (n === 0) return { messageType: type, problem: 'missing' } as const;
    if (n > 1) return { messageType: type, problem: 'repeated' } as const;
  }
  return undefined;
}
