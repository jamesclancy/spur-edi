// Structure compiler (REQ-GRM-003): the effective structure becomes a table-driven automaton that
// a matcher walks in linear time. Pure: no I/O (REQ-CON-002).
import { SpurError } from '@spur/domain';
import { canonicalJson, sha256Hex } from './checksum.ts';
import type { ResolvedGrammar } from './resolve.ts';
import type {
  GrammarDocument,
  GrammarIssue,
  RecordDef,
  StrictnessLevel,
  StructureNode,
} from './types.ts';

/** One position of a structure sequence: a record or a group, with its repeat bounds. */
export interface StructurePosition {
  readonly kind: 'record' | 'group';
  /** Record id, or group name. */
  readonly id: string;
  readonly min: number;
  readonly max: number;
  /** The record id that enters this position: the record itself, or the group's first record. */
  readonly trigger: string;
  /** A group's children. */
  readonly children?: StructureSequence;
}

/** An ordered list of positions with a lookup from trigger record id to position indexes. */
export interface StructureSequence {
  readonly positions: readonly StructurePosition[];
  /** Ascending position indexes per trigger record id. */
  readonly byTrigger: ReadonlyMap<string, readonly number[]>;
}

/** A compiled effective grammar: the automaton, the record lookup table and the strictness. */
export interface EffectiveGrammar {
  /** SHA-256 of the canonical JSON of `grammar` (REQ-GRM-003). */
  readonly checksum: string;
  readonly grammar: GrammarDocument;
  readonly structure: StructureSequence;
  /** Record definitions by id. */
  readonly records: ReadonlyMap<string, RecordDef>;
  /** Record ids the structure names anywhere. */
  readonly structureRecords: ReadonlySet<string>;
  /** `strictness.unknownRecord`, `error` when unset. */
  readonly unknownRecord: StrictnessLevel;
}

/** SHA-256 hex of the canonical JSON of the effective grammar. */
export function checksumGrammar(resolved: ResolvedGrammar): string {
  return sha256Hex(canonicalJson(resolved.grammar));
}

// Q-034: CCYY before YY so the longest token wins; every letter must belong to a token. Q-223
// adds `dd` (hundredths of a second) and optional parts in brackets, which may nest.
const FORMAT_TOKEN = /CCYY|YY|MM|DD|HH|mm|SS|dd|\[|\]|[A-Za-z]|[^A-Za-z[\]]+/g;
const TOKENS = new Set(['CCYY', 'YY', 'MM', 'DD', 'HH', 'mm', 'SS', 'dd']);

/** The message part naming the format language, shared with the X12 importer. */
export const FORMAT_LANGUAGE = 'CCYY, YY, MM, DD, HH, mm, SS, dd, [optional parts] and literals';

/**
 * True when `format` is in the Q-034 token language with the Q-223 optional parts: each token
 * used at most once, brackets balanced, and no optional part empty.
 */
export function isValidFormat(format: string): boolean {
  const used = new Set<string>();
  // Parts seen so far in each open bracket level; the outermost level is the format itself.
  const open: number[] = [0];
  for (const [part] of format.matchAll(FORMAT_TOKEN)) {
    if (part === '[') {
      open.push(0);
      continue;
    }
    if (part === ']') {
      if (open.length === 1 || open.pop() === 0) return false;
    } else if (/^[A-Za-z]/.test(part)) {
      if (!TOKENS.has(part) || used.has(part)) return false;
      used.add(part);
    }
    open[open.length - 1] = (open.at(-1) as number) + 1;
  }
  return open.length === 1;
}

function formatIssues(grammar: GrammarDocument): GrammarIssue[] {
  const issues: GrammarIssue[] = [];
  const check = (format: string | undefined, path: string, name: string): void => {
    if (format !== undefined && !isValidFormat(format)) {
      issues.push({
        path: `${path}/format`,
        message: `field ${name} has format "${format}" outside ${FORMAT_LANGUAGE}`,
        keyword: 'format',
      });
    }
  };
  for (const [id, record] of Object.entries(grammar.records ?? {})) {
    const pointer = `/records/${id.replace(/~/g, '~0').replace(/\//g, '~1')}/fields`;
    (record.fields ?? []).forEach((field, i) => {
      check(field.format, `${pointer}/${i}`, `${id}/${field.id}`);
      (field.composite ?? []).forEach((sub, j) => {
        check(sub.format, `${pointer}/${i}/composite/${j}`, `${id}/${field.id}.${sub.id}`);
      });
    });
  }
  return issues;
}

function compileSequence(nodes: readonly StructureNode[], seen: Set<string>): StructureSequence {
  const byTrigger = new Map<string, number[]>();
  const positions = nodes.map((node, index): StructurePosition => {
    const bounds = { min: node.min ?? 0, max: node.max ?? 1 };
    let position: StructurePosition;
    if (node.children !== undefined) {
      const children = compileSequence(node.children, seen);
      // Section 9: the first child of a group identifies the group.
      const first = children.positions[0] as StructurePosition;
      position = { kind: 'group', id: node.group, ...bounds, trigger: first.trigger, children };
    } else {
      seen.add(node.record);
      position = { kind: 'record', id: node.record, ...bounds, trigger: node.record };
    }
    const list = byTrigger.get(position.trigger) ?? [];
    list.push(index);
    byTrigger.set(position.trigger, list);
    return position;
  });
  return { positions, byTrigger };
}

/**
 * Compiles an effective grammar into a structure automaton (REQ-GRM-003). Each sequence lists its
 * positions with `min`/`max` and a trigger index; a group is entered on its first child's record.
 * Throws SpurError GRAMMAR_INVALID when a field `format` is outside the Q-034 token language.
 * `checksum` defaults to `checksumGrammar(resolved)`. Callers normally go through a `GrammarCache` so each grammar compiles once per process.
 */
export function compileGrammar(
  resolved: ResolvedGrammar,
  checksum: string = checksumGrammar(resolved),
): EffectiveGrammar {
  const grammar = resolved.grammar;
  const issues = formatIssues(grammar);
  if (issues.length > 0) {
    throw new SpurError('GRAMMAR_INVALID', `Grammar has an invalid format: ${issues[0]?.message}`, {
      details: { issues },
    });
  }
  const structureRecords = new Set<string>();
  const structure = compileSequence(grammar.structure ?? [], structureRecords);
  return {
    checksum,
    grammar,
    structure,
    records: new Map(Object.entries(grammar.records ?? {})),
    structureRecords,
    unknownRecord: grammar.syntax?.strictness?.unknownRecord ?? 'error',
  };
}
