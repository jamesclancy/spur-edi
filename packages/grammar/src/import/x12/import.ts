// X12 definition importer (REQ-GRM-012, ADR-012): turns a customer's own transaction-set
// definition, written in the version 1 template, into an X12 grammar wrapped in Spur's envelope,
// plus the code lists it defines (Q-031 format). Pure and canonical: no I/O (REQ-CON-002), and the
// same template always gives the same output.
import { SpurError } from '@spur/domain';
import type { z } from 'zod';
import { FORMAT_LANGUAGE, formatProblem } from '../../format.ts';
import type {
  Documentation,
  Field,
  GrammarDocument,
  GrammarIssue,
  RecordDef,
  StructureNode,
  SubField,
} from '../../types.ts';
import { MAX_NESTING_DEPTH, validateGrammar } from '../../validate.ts';
import {
  X12_ENVELOPE_SEGMENTS,
  X12_FUNCTIONAL_GROUP,
  X12_TRANSACTION_SET_GROUP,
  x12EnvelopeRecords,
  x12Syntax,
} from './envelope-records.ts';
import {
  type X12Template,
  type X12TemplateElement,
  type X12TemplateNode,
  type X12TemplateSubElement,
  x12TemplateSchema,
} from './template.ts';

/** A code list in the Q-031 file format: `CompiledCodeList` from `@spur/ports` minus the id. */
export interface GeneratedCodeList {
  /** The id grammar fields name in `codes`. */
  code: string;
  name: string;
  columns: string[];
  entries: Record<string, { meaning: string }>;
}

export interface X12ImportResult {
  grammar: GrammarDocument;
  codeLists: GeneratedCodeList[];
}

const ENVELOPE: ReadonlySet<string> = new Set(X12_ENVELOPE_SEGMENTS);
const RESERVED_LOOPS: ReadonlySet<string> = new Set([
  ...X12_ENVELOPE_SEGMENTS,
  X12_FUNCTIONAL_GROUP,
  X12_TRANSACTION_SET_GROUP,
]);
// The X12 codec's segment tag rule (WP-109).
const SEGMENT_ID = /^[A-Z0-9]{2,3}$/;
const DOC_KEYS = [
  'title',
  'description',
  'usage',
  'example',
  'notes',
  'seeAlso',
  'deprecated',
] as const;
const COMPOSITE_ONLY_FORBIDS = ['type', 'min', 'max', 'format', 'codes'] as const;

type Raw = Record<string, unknown>;
const isObject = (value: unknown): value is Raw =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const escapePointer = (token: string): string => token.replace(/~/g, '~0').replace(/\//g, '~1');
const pointer = (path: readonly PropertyKey[]): string =>
  path.map((token) => `/${escapePointer(String(token))}`).join('');

function zodIssues(issues: readonly z.core.$ZodIssue[]): GrammarIssue[] {
  return issues.flatMap((issue): GrammarIssue[] =>
    issue.code === 'unrecognized_keys'
      ? issue.keys.map((key) => ({
          path: pointer([...issue.path, key]),
          message: `unknown property "${key}"`,
          keyword: issue.code,
        }))
      : [{ path: pointer(issue.path), message: issue.message, keyword: issue.code }],
  );
}

/** Iterative, so a hostile template cannot overflow the stack before the depth check. */
function tooDeep(value: unknown): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [node, depth] = entry;
    if (typeof node !== 'object' || node === null) continue;
    if (depth > MAX_NESTING_DEPTH) return true;
    for (const child of Object.values(node)) stack.push([child, depth + 1]);
  }
  return false;
}

/**
 * Rules that need more than one node: ids, cross-references, duplicates, lengths and formats.
 * Walks the raw input with type guards, so it reports alongside the schema's own problems.
 */
class CrossChecks {
  readonly issues: GrammarIssue[] = [];
  readonly #segments: Raw;
  readonly #lists: Raw;
  readonly #loops = new Set<string>();

  constructor(input: Raw) {
    this.#segments = isObject(input.segments) ? input.segments : {};
    this.#lists = isObject(input.codeLists) ? input.codeLists : {};
    for (const [id, segment] of Object.entries(this.#segments)) {
      const path = `/segments/${escapePointer(id)}`;
      if (ENVELOPE.has(id)) {
        this.#add(
          path,
          `segment id ${id} is an X12 envelope segment; choose another id`,
          'envelope',
        );
      } else if (!SEGMENT_ID.test(id)) {
        this.#add(
          path,
          `segment id "${id}" must be 2 or 3 upper-case letters or digits`,
          'segmentId',
        );
      }
      if (isObject(segment) && Array.isArray(segment.elements)) {
        this.#elements(segment.elements, `${path}/elements`, true);
      }
    }
    if (Array.isArray(input.structure)) this.#structure(input.structure, '/structure');
  }

  #add(path: string, message: string, keyword: string): void {
    this.issues.push({ path, message, keyword });
  }

  #minMax(node: Raw, path: string, defaultMax: number | undefined): void {
    const min = typeof node.min === 'number' ? node.min : 0;
    const max = typeof node.max === 'number' ? node.max : defaultMax;
    if (max !== undefined && max < min) {
      this.#add(`${path}/max`, 'must be greater than or equal to min', 'maxAtLeastMin');
    }
  }

  #elements(list: readonly unknown[], base: string, top: boolean): void {
    const ids = new Set<string>();
    list.forEach((element, i) => {
      const path = `${base}/${i}`;
      if (!isObject(element)) return;
      if (typeof element.id === 'string') {
        if (ids.has(element.id)) {
          this.#add(`${path}/id`, `duplicate element id "${element.id}"`, 'duplicate');
        }
        ids.add(element.id);
      }
      if (top && element.composite !== undefined) {
        for (const key of COMPOSITE_ONLY_FORBIDS) {
          if (element[key] !== undefined) {
            this.#add(`${path}/${key}`, 'must not be set on a composite element', 'composite');
          }
        }
        if (Array.isArray(element.composite)) {
          this.#elements(element.composite, `${path}/composite`, false);
        }
        return;
      }
      if (top && element.type === undefined) {
        this.#add(`${path}/type`, 'is required on an element without composite', 'required');
      }
      this.#minMax(element, path, undefined);
      if (typeof element.format === 'string') {
        if (element.type !== 'DT' && element.type !== 'TM') {
          this.#add(`${path}/format`, 'applies to DT and TM elements only', 'format');
        } else {
          const problem = formatProblem(element.format);
          if (problem !== undefined) {
            this.#add(
              `${path}/format`,
              problem.kind === 'language'
                ? `"${element.format}" is outside ${FORMAT_LANGUAGE}`
                : `"${element.format}" ${problem.text}`,
              'format',
            );
          }
        }
      }
      if (typeof element.codes === 'string' && !Object.hasOwn(this.#lists, element.codes)) {
        this.#add(
          `${path}/codes`,
          `names code list "${element.codes}", which codeLists does not define`,
          'codeListExists',
        );
      }
    });
  }

  #structure(nodes: readonly unknown[], base: string): void {
    nodes.forEach((node, i) => {
      const path = `${base}/${i}`;
      if (!isObject(node)) return;
      this.#minMax(node, path, 1);
      const { segment, loop, children } = node;
      if (segment !== undefined && loop !== undefined) {
        this.#add(path, 'must name a segment or a loop, not both', 'structureNode');
      } else if (segment === undefined && loop === undefined) {
        this.#add(path, 'must name a segment or a loop', 'structureNode');
      }
      if (typeof segment === 'string') this.#segmentRef(segment, `${path}/segment`);
      if (loop === undefined) {
        if (children !== undefined)
          this.#add(`${path}/children`, 'only a loop has children', 'structureNode');
        return;
      }
      if (typeof loop === 'string') this.#loopName(loop, `${path}/loop`);
      if (children === undefined) {
        this.#add(`${path}/children`, 'is required on a loop', 'required');
      } else if (Array.isArray(children)) {
        const first: unknown = children[0];
        if (isObject(first) && (first.segment === undefined || first.loop !== undefined)) {
          this.#add(
            `${path}/children/0`,
            'the first child of a loop must be a segment, because it identifies the loop',
            'firstChild',
          );
        }
        this.#structure(children, `${path}/children`);
      }
    });
  }

  #segmentRef(id: string, path: string): void {
    if (ENVELOPE.has(id)) {
      this.#add(
        path,
        `${id} is an X12 envelope segment; the importer adds the envelope`,
        'envelope',
      );
    } else if (!Object.hasOwn(this.#segments, id)) {
      this.#add(path, `names segment "${id}", which segments does not define`, 'segmentExists');
    }
  }

  #loopName(name: string, path: string): void {
    if (RESERVED_LOOPS.has(name) || Object.hasOwn(this.#segments, name)) {
      this.#add(path, `loop name ${name} is taken by a segment or an envelope group`, 'envelope');
    } else if (this.#loops.has(name)) {
      this.#add(path, `duplicate loop name "${name}"`, 'duplicate');
    }
    this.#loops.add(name);
  }
}

function invalid(issues: GrammarIssue[]): SpurError {
  return new SpurError(
    'GRAMMAR_INVALID',
    `X12 definition template is invalid: ${issues.length} problem${issues.length === 1 ? '' : 's'}`,
    { details: { issues } },
  );
}

/** Validates a template and returns it typed, or throws GRAMMAR_INVALID listing every problem. */
export function parseX12Template(input: unknown): X12Template {
  if (tooDeep(input)) {
    throw invalid([
      {
        path: '',
        message: `must not nest objects and arrays deeper than ${MAX_NESTING_DEPTH} levels`,
        keyword: 'maxDepth',
      },
    ]);
  }
  const parsed = x12TemplateSchema.safeParse(input);
  const issues = parsed.success ? [] : zodIssues(parsed.error.issues);
  if (isObject(input)) issues.push(...new CrossChecks(input).issues);
  if (!parsed.success || issues.length > 0) throw invalid(issues);
  return parsed.data;
}

function docs(source: Documentation): Documentation {
  const out: Documentation = {};
  for (const key of DOC_KEYS) {
    if (source[key] !== undefined) Object.assign(out, { [key]: source[key] });
  }
  return out;
}

/** Copies the defined values of `keys` from `source`, in that order. */
function pick<T extends object, K extends keyof T>(
  source: T,
  keys: readonly K[],
): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
  return out;
}

function typed(type: string): Pick<SubField, 'type' | 'decimals'> {
  // Nn is an implied-decimal integer: N with n decimals (section 9).
  return type.startsWith('N')
    ? { type: 'N', decimals: Number(type.slice(1)) }
    : { type: type as SubField['type'] };
}

function subField(sub: X12TemplateSubElement): SubField {
  return {
    id: sub.id,
    ...docs(sub),
    ...typed(sub.type),
    ...pick(sub, ['req', 'min', 'max', 'format', 'codes']),
  };
}

function field(element: X12TemplateElement): Field {
  const head = { id: element.id, ...docs(element) };
  if (element.composite !== undefined) {
    return {
      ...head,
      ...pick(element, ['req', 'repeat']),
      composite: element.composite.map(subField),
    };
  }
  return {
    ...head,
    // The cross-checks guarantee a type on every element without composite.
    ...typed(element.type as string),
    ...pick(element, ['req', 'min', 'max', 'format', 'codes', 'repeat']),
  };
}

function structureNode(node: X12TemplateNode): StructureNode {
  const bounds = pick(node, ['min', 'max']);
  if (node.loop !== undefined) {
    return {
      group: node.loop,
      ...docs(node),
      ...bounds,
      // The cross-checks guarantee children on every loop.
      children: (node.children as X12TemplateNode[]).map(structureNode),
    };
  }
  return { record: node.segment as string, ...docs(node), ...bounds };
}

function codeLists(template: X12Template): GeneratedCodeList[] {
  return Object.entries(template.codeLists ?? {})
    .sort(([a], [b]) => (a < b ? -1 : 1)) // keys are unique
    .map(([code, list]) => ({
      code,
      name: list.name,
      columns: ['meaning'],
      entries: Object.fromEntries(
        Object.entries(list.entries).map(([value, entry]) => [value, { meaning: entry.meaning }]),
      ),
    }));
}

/**
 * Imports a customer's X12 transaction-set definition (template version 1). Throws SpurError
 * GRAMMAR_INVALID whose `details.issues` names the JSON Pointer of every problem in the template.
 */
export function importX12Definition(input: unknown): X12ImportResult {
  const template = parseX12Template(input);
  const envelope = x12EnvelopeRecords();
  const body: [string, RecordDef][] = Object.entries(template.segments).map(([id, segment]) => [
    id,
    { ...docs(segment), fields: segment.elements.map(field) },
  ]);
  const records: Record<string, RecordDef> = Object.fromEntries([
    ['ISA', envelope.ISA],
    ['GS', envelope.GS],
    ['ST', envelope.ST],
    ...body,
    ['SE', envelope.SE],
    ['GE', envelope.GE],
    ['IEA', envelope.IEA],
  ]);
  const grammar: GrammarDocument = {
    grammar: 1,
    editype: 'x12',
    messageType: template.messageType,
    version: template.version,
    extends: null,
    ...docs(template),
    // CR-028: the set id and X12 version are grammar data, not documentation.
    syntax: {
      ...x12Syntax(),
      transactionSetId: template.transactionSet,
      x12Version: template.x12Version,
    },
    envelope: { kind: 'x12', documentStart: 'ST', documentEnd: 'SE' },
    structure: [
      { record: 'ISA', min: 1, max: 1 },
      {
        group: X12_FUNCTIONAL_GROUP,
        title: 'Functional group',
        description: 'One GS..GE group of transaction sets.',
        min: 1,
        max: 99999,
        children: [
          { record: 'GS', min: 1, max: 1 },
          {
            group: X12_TRANSACTION_SET_GROUP,
            title: 'Transaction set',
            description: 'One ST..SE transaction set.',
            notes: 'Imported from a customer-supplied X12 definition (template version 1).',
            min: 1,
            max: 999999,
            children: [
              { record: 'ST', min: 1, max: 1 },
              ...template.structure.map(structureNode),
              { record: 'SE', min: 1, max: 1 },
            ],
          },
          { record: 'GE', min: 1, max: 1 },
        ],
      },
      { record: 'IEA', min: 1, max: 1 },
    ],
    records,
  };
  return { grammar: validateGrammar(grammar), codeLists: codeLists(template) };
}
