// Generator: directory definitions to grammar documents (section 9) and code lists (Q-031).
import { SpurError } from '@spur/domain';
import { type CutEntry, Describer } from './describe.ts';
import type {
  CodeListDef,
  ComponentRef,
  CompositeDef,
  ElementDef,
  SegmentDef,
  SegmentElementRef,
} from './directory.ts';
import {
  parseCodeListDirectory,
  parseCompositeDirectory,
  parseElementDirectory,
  parseSegmentDirectory,
} from './directory.ts';
import type { DirectoryTexts } from './discover.ts';
import { type MessageDef, parseMessageFile, type TableNode } from './message.ts';
import type { ReleaseId } from './releases.ts';
import { fieldShape, parseRepresentation } from './repr.ts';
import { parseServiceSegments, type ServiceSegments } from './service.ts';
import { sentenceCase } from './text.ts';

export interface Directory {
  elements: Map<string, ElementDef>;
  composites: Map<string, CompositeDef>;
  segments: Map<string, SegmentDef>;
  codeLists: Map<string, CodeListDef>;
  service: ServiceSegments;
  messages: MessageDef[];
}

export function parseDirectory(texts: DirectoryTexts): Directory {
  const codeLists = new Map<string, CodeListDef>();
  for (const [index, text] of [...texts.codes, texts.serviceCodes].entries()) {
    const file = index < texts.codes.length ? 'UNCL' : 'UNSL';
    for (const [id, list] of parseCodeListDirectory(text, file)) {
      if (codeLists.has(id))
        throw new SpurError('PARSE_SYNTAX', `${file}: code list ${id} is defined twice`);
      codeLists.set(id, list);
    }
  }
  return {
    elements: parseElementDirectory(texts.elements),
    composites: parseCompositeDirectory(texts.composites),
    segments: parseSegmentDirectory(texts.segments),
    codeLists,
    service: parseServiceSegments(texts.syntaxRules),
    messages: [...texts.messages.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([type, text]) => parseMessageFile(text, `${type} message`)),
  };
}

/** Grammar JSON as plain data; `parseGrammar` validates it in the tests and contract check. */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

export const codeListId = (element: string): string => `edifact_${element}`;

/** Syntax block of every generated grammar, as in the section 9 example (UNOC, level C). */
const SYNTAX: JsonObject = {
  charset: 'UNOC',
  separators: { segment: "'", element: '+', component: ':', repetition: '*', release: '?' },
  decimalMark: '.',
  strictness: { unknownRecord: 'error', length: 'error', mandatory: 'error', codes: 'warn' },
};

const put = (target: JsonObject, key: string, value: Json | undefined): void => {
  if (value !== undefined) target[key] = value;
};

/**
 * SPEC-Q-212: field ids must be unique within a record and within a composite (the tree keys
 * fields by id), but the directory repeats some, e.g. C090 lists 3286 five times. The first
 * occurrence keeps the directory id; the n-th repeat (n >= 2) is `<id>_<n>`.
 */
function uniqueIds<T extends { id: string }>(items: readonly T[]): { item: T; id: string }[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const n = (seen.get(item.id) ?? 0) + 1;
    seen.set(item.id, n);
    return { item, id: n === 1 ? item.id : `${item.id}_${n}` };
  });
}

class GrammarBuilder {
  private readonly dir: Directory;
  private readonly describer: Describer;
  private readonly config: ReleaseId;

  constructor(dir: Directory, describer: Describer, config: ReleaseId) {
    this.dir = dir;
    this.describer = describer;
    this.config = config;
  }

  /**
   * Element documentation: TRED for directory elements. Service data elements (UNH, UNT, UNS)
   * are not in TRED; they take the UNSL description when the element is coded, else the
   * remark the syntax rules give in that segment.
   */
  private elementDoc(
    id: string,
    tag: string,
  ): { title?: string; description?: string; notes?: string } {
    const element = this.dir.elements.get(id);
    if (element !== undefined) {
      const out: { title?: string; description?: string; notes?: string } = { title: element.name };
      const description = this.describer.describe('element', id, element.description);
      if (description !== undefined) out.description = description;
      if (element.note !== undefined) out.notes = element.note;
      return out;
    }
    const coded = this.dir.codeLists.get(id);
    const remark =
      coded?.description === undefined
        ? this.describer.describe(
            'service-element',
            `${tag}/${id}`,
            this.dir.service.remarks.get(`${tag}/${id}`),
          )
        : this.describer.describe('element', id, coded.description);
    const out: { title?: string; description?: string } =
      coded === undefined ? {} : { title: coded.name };
    if (remark !== undefined) out.description = remark;
    return out;
  }

  private simpleField(
    tag: string,
    id: string,
    ref: ComponentRef | SegmentElementRef,
    repr: string,
  ): JsonObject {
    const doc = this.elementDoc(ref.id, tag);
    const field: JsonObject = { id, title: doc.title ?? sentenceCase(ref.name) };
    put(field, 'description', doc.description);
    put(field, 'notes', doc.notes);
    if (ref.status === 'M') field.req = true;
    const shape = fieldShape(parseRepresentation(repr));
    field.type = shape.type;
    put(field, 'min', shape.min);
    field.max = shape.max;
    if (this.dir.codeLists.has(ref.id)) field.codes = codeListId(ref.id);
    return field;
  }

  private compositeField(
    tag: string,
    id: string,
    ref: SegmentElementRef,
    components: readonly ComponentRef[],
  ): JsonObject {
    const composite = this.dir.composites.get(ref.id);
    const field: JsonObject = { id, title: sentenceCase(composite?.name ?? ref.name) };
    put(
      field,
      'description',
      composite === undefined
        ? this.describer.describe(
            'service-composite',
            `${tag}/${ref.id}`,
            this.dir.service.remarks.get(`${tag}/${ref.id}`),
          )
        : this.describer.describe('composite', ref.id, composite.description),
    );
    put(field, 'notes', composite?.note);
    if (ref.status === 'M') field.req = true;
    field.composite = uniqueIds(components).map(({ item, id: subId }) =>
      this.simpleField(tag, subId, item, item.repr),
    );
    return field;
  }

  record(tag: string): JsonObject {
    // generatePack leaves out every message that uses a segment no input defines.
    const segment = (this.dir.segments.get(tag) ??
      this.dir.service.segments.get(tag)) as SegmentDef;
    const record: JsonObject = { title: sentenceCase(segment.name) };
    put(record, 'description', this.describer.describe('segment', tag, segment.description));
    put(record, 'notes', segment.note);
    record.fields = uniqueIds(segment.elements).map(({ item, id }) => {
      const field =
        item.components !== undefined
          ? this.compositeField(tag, id, item, item.components)
          : this.simpleField(tag, id, item, item.repr as string);
      put(field, 'repeat', item.repeat);
      return field;
    });
    return record;
  }

  private structure(message: MessageDef, nodes: readonly TableNode[]): JsonObject[] {
    return nodes.map((node) => {
      const description = this.describer.describe(
        node.kind === 'group' ? 'group' : 'segment-usage',
        `${message.type}/${node.position}`,
        message.clarifications.get(node.position),
      );
      const min = node.status === 'M' ? 1 : 0;
      if (node.kind === 'segment') {
        const out: JsonObject = { record: node.tag, min, max: node.repeat };
        put(out, 'description', description);
        return out;
      }
      const out: JsonObject = { group: `SG${node.number}`, title: `Segment group ${node.number}` };
      put(out, 'description', description);
      out.min = min;
      out.max = node.repeat;
      out.children = this.structure(message, node.children);
      return out;
    });
  }

  grammar(message: MessageDef): JsonObject {
    if (message.version !== this.config.version || message.release !== this.config.release) {
      throw new SpurError(
        'PARSE_SYNTAX',
        `${message.type} is version ${message.version}${message.release}, not ${this.config.id}`,
      );
    }
    const tags: string[] = [];
    const walk = (nodes: readonly TableNode[]): void => {
      for (const node of nodes) {
        if (node.kind === 'group') walk(node.children);
        else if (!tags.includes(node.tag)) tags.push(node.tag);
      }
    };
    walk(message.structure);
    const doc: JsonObject = {
      grammar: 1,
      editype: 'edifact',
      messageType: `${message.type}_${this.config.id}`,
      version: 1,
      extends: null,
      title: `${message.name} (UN/EDIFACT ${message.type}, ${this.config.version}.${this.config.release})`,
    };
    put(doc, 'description', this.describer.describe('message', message.type, message.description));
    doc.syntax = SYNTAX;
    doc.envelope = { kind: 'edifact', documentStart: 'UNH', documentEnd: 'UNT' };
    doc.structure = this.structure(message, message.structure);
    doc.records = Object.fromEntries(tags.map((tag) => [tag, this.record(tag)]));
    return doc;
  }
}

export interface CodeListFile {
  code: string;
  name: string;
  columns: ['meaning'];
  entries: Record<string, { meaning: string }>;
}

export function codeListFile(list: CodeListDef): CodeListFile {
  const entries: Record<string, { meaning: string }> = {};
  for (const code of list.codes) {
    // The first definition of a code wins; the directory has no duplicates in D.96A.
    if (entries[code.code] === undefined) entries[code.code] = { meaning: code.name };
  }
  return { code: codeListId(list.id), name: list.name, columns: ['meaning'], entries };
}

export interface SkippedMessage {
  message: string;
  /** The segments it uses that no directory part defines. */
  segments: string[];
}

export interface GeneratedPack {
  /** Path inside the pack folder to file content, in a stable order. */
  files: Map<string, string>;
  messages: string[];
  /** Messages left out because they use a segment that no input defines. */
  skipped: SkippedMessage[];
  codeLists: string[];
  cut: CutEntry[];
}

const LINE_WIDTH = 100;

function formatJson(value: unknown, indent: string, column: number, comma: boolean): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.every((v) => v === null || typeof v !== 'object')) {
      const inline = `[${value.map((v) => JSON.stringify(v)).join(', ')}]`;
      if (column + inline.length + (comma ? 1 : 0) <= LINE_WIDTH) return inline;
    }
    const items = value.map(
      (v, i) => `${inner}${formatJson(v, inner, inner.length, i < value.length - 1)}`,
    );
    return `[\n${items.join(',\n')}\n${indent}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return '{}';
  const items = entries.map(([key, v], i) => {
    const head = `${inner}${JSON.stringify(key)}: `;
    return `${head}${formatJson(v, inner, head.length, i < entries.length - 1)}`;
  });
  return `{\n${items.join(',\n')}\n${indent}}`;
}

/**
 * JSON with two-space indent and a final newline, laid out as the repository's Biome JSON
 * formatter does (objects expanded, short arrays of scalars on one line within 100 columns),
 * so the committed pack passes `biome check` byte for byte.
 */
export const toJson = (value: unknown): string => `${formatJson(value, '', 0, false)}\n`;

/**
 * The segments a message uses that neither the segment directory nor the syntax rules define,
 * in table order (D.01B: the syntax version 4 group segments UGH and UGT, Q-1117).
 */
function missingSegmentsOf(message: MessageDef, dir: Directory): string[] {
  const found: string[] = [];
  const walk = (nodes: readonly TableNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'group') walk(node.children);
      else if (
        !dir.segments.has(node.tag) &&
        !dir.service.segments.has(node.tag) &&
        !found.includes(node.tag)
      )
        found.push(node.tag);
    }
  };
  walk(message.structure);
  return found;
}

/**
 * Generates a grammar per message and a file per code list. A message using a segment that no
 * input defines is left out and listed in `skipped`; if that leaves no message at all, it
 * refuses, since that points at a missing segment directory or a parse fault (WP-920).
 */
export function generatePack(
  dir: Directory,
  config: ReleaseId,
  describer = new Describer(),
): GeneratedPack {
  const builder = new GrammarBuilder(dir, describer, config);
  const files = new Map<string, string>();
  const messages: string[] = [];
  const skipped: SkippedMessage[] = [];
  for (const message of dir.messages) {
    const missing = missingSegmentsOf(message, dir);
    if (missing.length > 0) {
      skipped.push({ message: `${message.type}_${config.id}`, segments: missing });
      continue;
    }
    const grammar = builder.grammar(message);
    const type = grammar.messageType as string;
    messages.push(type);
    files.set(`${type}.json`, toJson(grammar));
  }
  // SPEC-Q-1148: every message skipped points at a missing segment directory.
  if (messages.length === 0 && skipped.length > 0) {
    throw new SpurError(
      'NOT_FOUND',
      `every message of the ${config.version}.${config.release} directory uses a segment no input ` +
        `defines (${skipped.map((s) => `${s.message}: ${s.segments.join(', ')}`).join('; ')}); ` +
        'is the segment directory missing or unreadable?',
      { details: { role: 'segments', reason: 'all-skipped', release: config.id, skipped } },
    );
  }
  const codeLists = [...dir.codeLists.keys()].sort();
  for (const id of codeLists) {
    files.set(
      `codes/${codeListId(id)}.json`,
      toJson(codeListFile(dir.codeLists.get(id) as CodeListDef)),
    );
  }
  return {
    files,
    messages,
    skipped,
    codeLists: codeLists.map(codeListId),
    cut: describer.cut(),
  };
}
