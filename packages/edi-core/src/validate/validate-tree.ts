// Field validation (WP-110): one engine checks field values against the grammar for every
// editype, after a codec has tokenized and the structure automaton has built the tree (section 9),
// and again on output trees before they are written.
import type { ErrorCode } from '@spur/domain';
import type {
  EffectiveGrammar,
  Field,
  GrammarDocument,
  StructureSequence,
  SubField,
} from '@spur/grammar';
import {
  createIssue,
  type Issue,
  type IssueKind,
  type IssueLocation,
  type IssueParams,
} from '../issues/index.ts';
import type { SourcePositions } from '../structure/tree-builder.ts';
import type { FieldValue, Node } from '../tree/types.ts';
import type { CodeListLookup, CodeListMembership } from './code-lists.ts';
import { matchesFormat } from './date-format.ts';

/** `parse` checks a tree built from input; `serialize` checks an output tree before writing. */
export type ValidationMode = 'parse' | 'serialize';

export interface ValidateTreeOptions {
  readonly codeLists: CodeListLookup;
  readonly mode: ValidationMode;
  /**
   * Source positions from `buildTree`, so issues carry segment or line number and byte offset.
   * Leave unset for trees without source bytes, such as a mapping's output (Q-034).
   */
  readonly positions?: SourcePositions;
}

type Composite = { readonly [subField: string]: string };

/** Typed parameters for `report`, minus the record id every issue gets. */
type ReportFn = <K extends IssueKind>(kind: K, params: Omit<IssueParams<K>, 'recordId'>) => void;

const INTEGER = /^-?\d+$/;
const DIGITS = /^\d+$/;
const HAS_DIGIT = /\d/;
const REPEAT_KEY = /^(.+)\[(\d+)\]$/;

/**
 * Validates every record of `tree` against `grammar` (section 9 field properties and strictness)
 * and returns the issues found. In `serialize` mode field and record problems carry
 * `SERIALIZE_INVALID`; a missing code list stays `CONFIG_INVALID` in either mode.
 */
export function validateTree(
  tree: Node,
  grammar: EffectiveGrammar,
  options: ValidateTreeOptions,
): Issue[] {
  return new TreeValidator(grammar, options).run(tree);
}

class TreeValidator {
  readonly #grammar: EffectiveGrammar;
  readonly #doc: GrammarDocument;
  readonly #options: ValidateTreeOptions;
  readonly #decimal: RegExp;
  readonly #issues: Issue[] = [];
  readonly #lists = new Map<string, CodeListMembership | undefined>();
  readonly #missingLists = new Set<string>();
  /** Group names the grammar's structure defines, at any depth. */
  readonly #groups: ReadonlySet<string>;

  constructor(grammar: EffectiveGrammar, options: ValidateTreeOptions) {
    this.#grammar = grammar;
    this.#doc = grammar.grammar;
    this.#options = options;
    this.#groups = groupNames(grammar.structure);
    const mark = this.#doc.syntax?.decimalMark === ',' ? ',' : '\\.';
    // SPEC-Q-126: sign is a leading minus only; the mark needs digits after it.
    this.#decimal = new RegExp(`^-?(?:\\d+(?:${mark}(\\d+))?|${mark}(\\d+))$`);
  }

  run(tree: Node): Issue[] {
    this.#container(tree, '');
    return this.#issues;
  }

  /** Walks the children of a container (the root or a group), numbering them by `rec`. */
  #container(node: Node, path: string): void {
    const seen = new Map<string, number>();
    for (const child of node.c ?? []) {
      const n = (seen.get(child.rec) ?? 0) + 1;
      seen.set(child.rec, n);
      const childPath = path === '' ? `${child.rec}[${n}]` : `${path}/${child.rec}[${n}]`;
      this.#node(child, childPath);
    }
  }

  #node(node: Node, path: string): void {
    const def = this.#grammar.records.get(node.rec);
    if (node.c !== undefined && (def === undefined || this.#isGroupInstance(node))) {
      this.#container(node, path);
      return;
    }
    if (def !== undefined) {
      this.#record(node, path, def.fields ?? []);
      if (node.c !== undefined) this.#recordChildren(node, node.c, path);
    } else if (this.#options.mode === 'serialize') {
      // Parse mode: the tree builder has reported unknown records already.
      this.#emit('record.unknown', { recordId: node.rec }, this.#location(node, path));
    }
  }

  /**
   * Whether a node with `c` whose name is a record is a group instance. Q-029: group instances
   * hold their children in `c` and have empty `f`, as the tree builder makes them. A group may
   * share its name with a record (IDoc groups are named after their first segment), so for such a
   * name a node with no fields is a group. A node with any field is a record that a mapping script
   * gave children (`add('LINE', {...})` then `add('LINE/NOTE')`), so its fields are still checked.
   * A record-only name is always a record (`add('HDR/LIN')`).
   */
  #isGroupInstance(node: Node): boolean {
    return this.#groups.has(node.rec) && Object.keys(node.f).length === 0;
  }

  /**
   * Children under a record: no codec builds them, and writers treat a node with `c` as a group,
   * so the record would be dropped from the output without a word. SPEC-Q-866: in serialize mode
   * each child, or the record itself when `c` is empty, is reported as `record.outOfOrder` (an
   * error under any strictness); the children are still validated.
   */
  #recordChildren(node: Node, children: readonly Node[], path: string): void {
    if (this.#options.mode === 'serialize') {
      const misplaced = children.length === 0 ? [{ node, path }] : this.#paths(children, path);
      for (const at of misplaced) {
        this.#emit(
          'record.outOfOrder',
          { recordId: at.node.rec },
          this.#location(at.node, at.path),
        );
      }
    }
    this.#container(node, path);
  }

  /** Node paths of `children` under `path`, numbered by `rec` as `#container` numbers them. */
  #paths(children: readonly Node[], path: string): { node: Node; path: string }[] {
    const seen = new Map<string, number>();
    return children.map((child) => {
      const n = (seen.get(child.rec) ?? 0) + 1;
      seen.set(child.rec, n);
      return { node: child, path: `${path}/${child.rec}[${n}]` };
    });
  }

  #record(node: Node, path: string, fields: readonly Field[]): void {
    const location = this.#location(node, path);
    const report: ReportFn = (kind, params) => {
      // The spread keeps every key of `params`; TypeScript cannot see through Omit here.
      this.#emit(kind, { ...params, recordId: node.rec } as IssueParams<typeof kind>, location);
    };
    const repeats = repeatKeys(node.f);
    for (const field of fields) {
      if (field.composite === undefined) this.#simple(node.f, field, report);
      else this.#composite(node.f, field, field.composite, repeats.get(field.id), report);
    }
  }

  #simple(f: Node['f'], field: SubField, report: ReportFn): void {
    const value = own(f, field.id);
    if (value !== undefined && typeof value === 'object' && !Array.isArray(value)) {
      report('field.badShape', { field: field.id, expected: 'simple' });
      return;
    }
    // SPEC-Q-126: empty values are absent; repetitions count up to the last present one.
    const list = value === undefined ? [] : typeof value === 'string' ? [value] : value;
    const count = presentCount(list.map((item) => item !== ''));
    if (count === 0) {
      if (field.req === true) report('field.missing', { field: field.id });
      return;
    }
    const max = field.repeat ?? 1;
    if (count > max) report('field.tooManyRepeats', { field: field.id, max });
    list.forEach((item, i) => {
      if (item === '') return;
      this.#value(
        item,
        field,
        typeof value === 'string' ? field.id : `${field.id}[${i + 1}]`,
        report,
      );
    });
  }

  #composite(
    f: Node['f'],
    field: Field,
    subs: readonly SubField[],
    extra: ReadonlyMap<number, FieldValue> | undefined,
    report: ReportFn,
  ): void {
    const reps = new Map<number, FieldValue>(extra);
    const first = own(f, field.id);
    if (first !== undefined) reps.set(1, first);
    let count = 0;
    let badShape = false;
    const present: [number, Composite][] = [];
    for (const [n, value] of [...reps].sort((a, b) => a[0] - b[0])) {
      const address = n === 1 ? field.id : `${field.id}[${n}]`;
      if (typeof value !== 'object' || Array.isArray(value)) {
        report('field.badShape', { field: address, expected: 'composite' });
        badShape = true;
        continue;
      }
      if (Object.values(value).some((sub) => sub !== '')) {
        count = Math.max(count, n);
        present.push([n, value]);
      }
    }
    if (count === 0) {
      // A wrongly shaped value is already reported; calling it missing as well would be noise.
      if (field.req === true && !badShape) report('field.missing', { field: field.id });
      return;
    }
    const max = field.repeat ?? 1;
    if (count > max) report('field.tooManyRepeats', { field: field.id, max });
    for (const [n, value] of present) {
      const prefix = n === 1 ? field.id : `${field.id}[${n}]`;
      for (const sub of subs) {
        const address = `${prefix}.${sub.id}`;
        const item = own(value, sub.id);
        if (item === undefined || item === '') {
          if (sub.req === true) report('field.missing', { field: address });
        } else {
          this.#value(item, sub, address, report);
        }
      }
    }
  }

  /** Length, type, decimals, format and code checks of one non-empty value. */
  #value(value: string, spec: SubField, field: string, report: ReportFn): void {
    const numeric = spec.type === 'N' || spec.type === 'R';
    // SPEC-Q-126: numeric lengths count digits only, without sign or decimal mark (EDIFACT, X12).
    const length = numeric ? value.replace(/\D/g, '').length : [...value].length;
    if (spec.min !== undefined && length < spec.min) {
      report('field.tooShort', { field, min: spec.min });
    }
    if (spec.max !== undefined && length > spec.max) {
      report('field.tooLong', { field, max: spec.max });
    }
    this.#type(value, spec, field, report);
    if (spec.codes !== undefined) this.#code(value, spec.codes, field, report);
  }

  #type(value: string, spec: SubField, field: string, report: ReportFn): void {
    switch (spec.type) {
      case 'A':
        // SPEC-Q-126: alphabetic means no digits; spaces and punctuation pass.
        if (HAS_DIGIT.test(value)) report('field.badType', { field, type: 'A' });
        return;
      case 'N':
        if (!INTEGER.test(value)) report('field.badType', { field, type: 'N' });
        return;
      case 'R': {
        const match = this.#decimal.exec(value);
        if (match === null) {
          report('field.badType', { field, type: 'R' });
          return;
        }
        const fraction = match[1] ?? match[2] ?? '';
        if (spec.decimals !== undefined && fraction.length > spec.decimals) {
          report('field.tooManyDecimals', { field, decimals: spec.decimals });
        }
        return;
      }
      case 'DT':
      case 'TM':
        if (spec.format !== undefined) {
          if (!matchesFormat(value, spec.format)) {
            report('field.badFormat', { field, format: spec.format });
          }
        } else if (!DIGITS.test(value)) {
          report('field.badType', { field, type: spec.type });
        }
        return;
      default:
        // AN, ID and B: any characters; charsets are checked by the codecs (WP-103).
        return;
    }
  }

  #code(value: string, codeList: string, field: string, report: ReportFn): void {
    if (!this.#lists.has(codeList)) this.#lists.set(codeList, this.#options.codeLists(codeList));
    const list = this.#lists.get(codeList);
    if (list === undefined) {
      // Reported once per tree, at its first use, so a missing list does not flood the issues.
      if (!this.#missingLists.has(codeList)) {
        this.#missingLists.add(codeList);
        report('codeList.missing', { field, codeList });
      }
      return;
    }
    if (!list.has(value)) report('field.badCode', { field, codeList });
  }

  #location(node: Node, nodePath: string): IssueLocation {
    const position = this.#options.positions?.get(node);
    return {
      nodePath,
      ...(position?.segment === undefined ? {} : { segment: position.segment }),
      ...(position?.offset === undefined ? {} : { offset: position.offset }),
    };
  }

  #emit<K extends IssueKind>(kind: K, params: IssueParams<K>, location: IssueLocation): void {
    const issue = createIssue(kind, params, location, { grammar: this.#doc });
    const code: ErrorCode =
      this.#options.mode === 'serialize' && issue.code !== 'CONFIG_INVALID'
        ? 'SERIALIZE_INVALID'
        : issue.code;
    this.#issues.push(code === issue.code ? issue : { ...issue, code });
  }
}

const GROUP_NAMES = new WeakMap<StructureSequence, ReadonlySet<string>>();

/** Every group name in `structure`, cached per compiled grammar. Iterative, for deep nesting. */
function groupNames(structure: StructureSequence): ReadonlySet<string> {
  const cached = GROUP_NAMES.get(structure);
  if (cached !== undefined) return cached;
  const names = new Set<string>();
  const stack: StructureSequence[] = [structure];
  for (let seq = stack.pop(); seq !== undefined; seq = stack.pop()) {
    for (const position of seq.positions) {
      if (position.kind !== 'group') continue;
      names.add(position.id);
      if (position.children !== undefined) stack.push(position.children);
    }
  }
  GROUP_NAMES.set(structure, names);
  return names;
}

/** Repetitions 2..n of composites, stored under `C516[2]`, `C516[3]` (SPEC-Q-079), by field id. */
function repeatKeys(f: Node['f']): Map<string, Map<number, FieldValue>> {
  const byField = new Map<string, Map<number, FieldValue>>();
  for (const [key, value] of Object.entries(f)) {
    const match = REPEAT_KEY.exec(key);
    if (match === null) continue;
    const [, id, n] = match as unknown as [string, string, string];
    const reps = byField.get(id) ?? new Map<number, FieldValue>();
    reps.set(Number(n), value);
    byField.set(id, reps);
  }
  return byField;
}

/** Number of repetitions up to the last present one. */
function presentCount(present: readonly boolean[]): number {
  return present.lastIndexOf(true) + 1;
}

function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
