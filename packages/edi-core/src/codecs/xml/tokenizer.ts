// Streaming XML tokenizer (WP-107): `saxes` events become record tokens for the shared structure
// engine (REQ-GRM-014). Untrusted input: no DTD is accepted (so no entity expansion and no
// external entities), nesting depth and element count stop at the tree contract's limits, and
// tokenizer issues stop at MAX_XML_ISSUES, so work and memory stay proportional to the input.
import type { ErrorSeverity } from '@spur/domain';
import type { Field, GrammarDocument } from '@spur/grammar';
import { type SaxesAttributeNS, SaxesParser, type SaxesTagNS } from 'saxes';
import type { Issue } from '../../issues/index.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import { MAX_TREE_DEPTH, MAX_TREE_NODES } from '../../tree/schema.ts';
import type { FieldValue } from '../../tree/types.ts';
import { setField } from '../json/grammar-mode.ts';
import { NodeBound, nodeBounds } from '../node-bound.ts';
import { InputFailure, type InputLocation, XmlInput } from './input.ts';
import { NamespaceTable, XMLNS_URI } from './names.ts';

/**
 * Deepest element nesting accepted, the root element being level 0, as the root node is in the
 * tree contract. Deeper input is `PARSE_SYNTAX`, so a hostile document cannot grow the open
 * element stack without bound.
 */
export const MAX_XML_DEPTH = MAX_TREE_DEPTH;

/**
 * Most elements below the root one document may hold, as `MAX_TREE_NODES` (Q-122 point 6). Every
 * element counts, records, fields, sub-fields and skipped deeper elements alike, since each may
 * become a node or a field value or cost an issue. More is `PARSE_SYNTAX` with line and byte offset.
 */
export const MAX_XML_ELEMENTS = MAX_TREE_NODES;

/**
 * Most `PARSE_STRUCTURE` issues one document reports one by one. Further issues are counted and
 * reported as one closing issue with the worst suppressed severity, so a document cannot grow the
 * issue list without bound and an error is never hidden.
 */
export const MAX_XML_ISSUES = 1000;

/** Limits of one tokenizer. Callers may only lower them: they default to the tree contract's. */
export interface XmlLimits {
  /** Most elements below the root, at most and by default `MAX_XML_ELEMENTS`. */
  readonly maxElements?: number;
  /** Most nodes the tree built from the records may hold, root included; `MAX_TREE_NODES` at most. */
  readonly maxNodes?: number;
}

/** `Node.f` keys that would reach `Object.prototype` (SPEC-Q-079). */
const RESERVED_KEY = '__proto__';

class SyntaxFailure extends Error {
  readonly position: number | undefined;
  constructor(reason: string, position?: number) {
    super(reason);
    this.position = position;
  }
}

/** A child element of a field element: one composite sub-field. */
interface SubElement {
  readonly name: string;
  text: string;
}

/** An open element below the root. */
interface Open {
  /** 1: record, 2: field, 3: sub-field, 4 and deeper: not representable, skipped. */
  readonly level: number;
  readonly name: string;
  readonly at: InputLocation;
  text: string;
  /** Attributes as `@name` ids, in document order. */
  readonly attributes: Array<[string, string]>;
  /** Field elements of a record, sub-field elements of a field. */
  readonly children: SubElement[];
  hasChildren: boolean;
  /** Record level only: the fields collected so far. */
  readonly fields?: Record<string, FieldValue>;
}

/**
 * Tokenizes one XML document fed as byte chunks. `write` may be called any number of times with
 * chunks of any size, then `end` once; the records and issues equal a single-buffer parse.
 */
export class XmlTokenizer {
  readonly records: RecordToken[] = [];
  readonly issues: Issue[] = [];
  readonly #input = new XmlInput();
  readonly #parser: SaxesParser<{ xmlns: true; position: true }>;
  readonly #names: NamespaceTable;
  readonly #root: string | undefined;
  readonly #fields: ReadonlyMap<string, ReadonlyMap<string, Field>>;
  readonly #unknown: ErrorSeverity;
  readonly #stack: Open[] = [];
  #depth = -1;
  #failed = false;
  /** Elements below the root seen so far. */
  #elements = 0;
  /** Issues past MAX_XML_ISSUES: how many, the worst severity and where the first one was. */
  #suppressed: { count: number; severity: ErrorSeverity; at: InputLocation } | undefined;

  readonly #maxElements: number;
  /**
   * SPEC-Q-183: the most nodes the records so far can add, groups they open included. Past it no
   * further record or structure issue is kept (Q-122).
   */
  readonly #nodes: NodeBound;
  #full = false;

  constructor(grammar: GrammarDocument, limits: XmlLimits = {}) {
    this.#maxElements = Math.min(limits.maxElements ?? MAX_XML_ELEMENTS, MAX_XML_ELEMENTS);
    this.#nodes = new NodeBound(nodeBounds(grammar.structure ?? []), limits.maxNodes);
    this.#names = new NamespaceTable(grammar);
    this.#root = grammar.syntax?.root;
    this.#unknown = grammar.syntax?.strictness?.unknownRecord === 'warn' ? 'warning' : 'error';
    this.#fields = new Map(
      Object.entries(grammar.records ?? {}).map(([id, record]) => [
        id,
        new Map((record.fields ?? []).map((field) => [field.id, field])),
      ]),
    );
    const parser = new SaxesParser({ xmlns: true, position: true });
    parser.on('error', (error) => {
      throw new SyntaxFailure(error.message.replace(/^(?:[^:]*:)?\d+:\d+: /, ''));
    });
    parser.on('doctype', () => {
      throw new SyntaxFailure('a document type declaration (DTD) is not accepted');
    });
    parser.on('opentagstart', (tag) => this.#openStart(tag.name));
    parser.on('opentag', (tag) => this.#open(tag));
    parser.on('closetag', () => this.#close());
    parser.on('text', (text) => this.#text(text));
    parser.on('cdata', (text) => this.#text(text));
    this.#parser = parser;
  }

  /** Feeds a chunk of the document. */
  write(chunk: Uint8Array): void {
    if (this.#failed) return;
    this.#guard(() => this.#feed(this.#input.push(chunk)));
  }

  /** Ends the document; records and issues are complete afterwards. */
  end(): void {
    if (!this.#failed) {
      this.#guard(() => {
        this.#feed(this.#input.end());
        this.#parser.close();
      });
    }
    this.#flushSuppressed();
  }

  #flushSuppressed(): void {
    const suppressed = this.#suppressed;
    if (suppressed === undefined) return;
    this.#suppressed = undefined;
    this.issues.push({
      code: 'PARSE_STRUCTURE',
      severity: suppressed.severity,
      message: `${suppressed.count} further issues were suppressed after the first ${MAX_XML_ISSUES}, from line ${suppressed.at.line}, byte ${suppressed.at.offset}`,
      segment: suppressed.at.line,
      offset: suppressed.at.offset,
    });
  }

  /** True when the input was not well-formed XML (a `PARSE_SYNTAX` issue was reported). */
  get failed(): boolean {
    return this.#failed;
  }

  #feed(text: string): void {
    if (text !== '') this.#parser.write(text);
  }

  #guard(run: () => void): void {
    try {
      run();
    } catch (error) {
      let offset: number;
      let line: number;
      let why: string;
      if (error instanceof InputFailure) {
        offset = error.offset;
        line =
          this.#input.charset === undefined ? 1 : this.#input.locate(this.#parser.position).line;
        why = error.message;
      } else if (error instanceof SyntaxFailure) {
        const at = this.#input.locate(error.position ?? this.#parser.position);
        offset = at.offset;
        line = at.line;
        why = error.message;
      } else throw error;
      this.#failed = true;
      this.issues.push({
        code: 'PARSE_SYNTAX',
        severity: 'error',
        message: `Invalid XML at line ${line}, byte ${offset}: ${why}`,
        segment: line,
        offset,
      });
    }
  }

  #pending: InputLocation | undefined;

  #openStart(qname: string): void {
    this.#depth++;
    if (this.#depth > MAX_XML_DEPTH) {
      throw new SyntaxFailure(`elements nest deeper than ${MAX_XML_DEPTH} levels`);
    }
    // The parser has read `<`, the name and one delimiter.
    const start = this.#parser.position - qname.length - 2;
    if (this.#depth > 0 && ++this.#elements > this.#maxElements) {
      throw new SyntaxFailure(`the document holds more than ${this.#maxElements} elements`, start);
    }
    this.#pending = this.#input.locate(start);
  }

  #open(tag: SaxesTagNS): void {
    const at = this.#pending as InputLocation;
    const name = this.#name(tag.uri, tag.local, tag.name, at);
    const attributes: Array<[string, string]> = [];
    for (const attribute of Object.values(tag.attributes) as SaxesAttributeNS[]) {
      if (attribute.uri === XMLNS_URI) continue;
      const id = `@${this.#name(attribute.uri, attribute.local, attribute.name, at)}`;
      attributes.push([id, attribute.value]);
    }
    if (this.#depth === 0) {
      if (this.#root !== undefined && name !== this.#root) {
        this.#structure('error', `The root element is ${name}, expected ${this.#root}`, at);
      }
      if (attributes.length > 0) {
        this.#structure(this.#unknown, 'Attributes of the root element are not kept', at);
      }
      return;
    }
    const parent = this.#stack.at(-1);
    if (parent !== undefined) parent.hasChildren = true;
    if (this.#depth === 4) {
      this.#structure(this.#unknown, `Element ${name} nests too deep to be a field; not kept`, at);
    }
    const element: Open = {
      level: this.#depth,
      name,
      at,
      text: '',
      attributes,
      children: [],
      hasChildren: false,
      ...(this.#depth === 1 ? { fields: {} } : {}),
    };
    this.#stack.push(element);
    if (this.#depth === 1) this.#openRecord(element);
  }

  /** A record's attributes are its first fields, in document order. */
  #openRecord(element: Open): void {
    const fields = element.fields as Record<string, FieldValue>;
    const defs = this.#fields.get(element.name);
    for (const [id, value] of element.attributes) {
      this.#check(element, defs, id);
      if (id !== RESERVED_KEY) setField(fields, id, value);
    }
  }

  #text(text: string): void {
    const top = this.#stack.at(-1);
    if (top === undefined) {
      // Text in the root element itself (outside it, the parser accepts only whitespace).
      if (this.#depth === 0 && !isBlank(text)) {
        this.#structure(this.#unknown, 'Text in the root element is not kept', this.#here());
      }
      return;
    }
    // Text below a sub-field is not representable; its element was reported when opened.
    if (top.level <= 3) top.text += text;
  }

  #close(): void {
    const depth = this.#depth--;
    if (depth === 0) return;
    const element = this.#stack.pop() as Open;
    if (element.level === 1) this.#closeRecord(element);
    else if (element.level === 2) this.#closeField(element, this.#stack.at(-1) as Open);
    else if (element.level === 3) {
      const field = this.#stack.at(-1) as Open;
      if (element.attributes.length > 0 || element.hasChildren) {
        this.#structure(
          this.#unknown,
          `Sub-field ${field.name}.${element.name} has attributes or child elements; only its text is kept`,
          element.at,
        );
      }
      field.children.push({ name: element.name, text: element.text });
    }
  }

  #closeRecord(element: Open): void {
    if (this.#full) return;
    if (!this.#nodes.take(element.name)) {
      this.#full = true;
      // The issue that stops reading is kept past MAX_XML_ISSUES, before the summary (Q-183).
      this.issues.push({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        message: `Record ${element.name} at line ${element.at.line}, byte ${element.at.offset} makes the tree hold more than ${this.#nodes.max} nodes; later records are not kept`,
        recordId: element.name,
        segment: element.at.line,
        offset: element.at.offset,
      });
      return;
    }
    const fields = element.fields as Record<string, FieldValue>;
    const defs = this.#fields.get(element.name);
    if (!isBlank(element.text)) {
      this.#structure(this.#unknown, `Text in record ${element.name} is not kept`, element.at, {
        recordId: element.name,
      });
    }
    // A field that may repeat is always a list, so one repetition reads back the same way.
    for (const def of defs?.values() ?? []) {
      const value = fields[def.id];
      if ((def.repeat ?? 1) > 1 && typeof value === 'string' && Object.hasOwn(fields, def.id)) {
        setField(fields, def.id, [value]);
      }
    }
    this.records.push({
      id: element.name,
      fields,
      segment: element.at.line,
      offset: element.at.offset,
    });
  }

  // SPEC-Q-166: a field element without attributes or child elements is a plain value; one the
  // grammar declares composite, or that has attributes or child elements, is a composite.
  #closeField(element: Open, record: Open): void {
    const defs = this.#fields.get(record.name);
    const def = this.#check(record, defs, element.name);
    const structured = element.attributes.length > 0 || element.hasChildren;
    const fields = record.fields as Record<string, FieldValue>;
    if (def?.composite === undefined && !structured) {
      this.#add(record, fields, element.name, element.text, element.at);
      return;
    }
    const where = { recordId: record.name, field: element.name };
    if (def !== undefined && def.composite === undefined) {
      this.#structure(
        this.#unknown,
        `Field ${element.name} is not a composite but has attributes or child elements`,
        element.at,
        where,
      );
    }
    if (!isBlank(element.text)) {
      this.#structure(
        this.#unknown,
        `Text in composite field ${element.name} is not kept`,
        element.at,
        where,
      );
    }
    const subs = def?.composite === undefined ? undefined : new Set(def.composite.map((s) => s.id));
    const value: Record<string, string> = {};
    const parts: Array<[string, string]> = [
      ...element.attributes,
      ...element.children.map((child): [string, string] => [child.name, child.text]),
    ];
    for (const [id, text] of parts) {
      const subWhere = { recordId: record.name, field: `${element.name}.${id}` };
      if (subs !== undefined && !subs.has(id)) {
        this.#structure(
          this.#unknown,
          `Field ${element.name}.${id} is not defined in the grammar`,
          element.at,
          subWhere,
        );
      }
      if (id === RESERVED_KEY) continue;
      if (Object.hasOwn(value, id)) {
        this.#structure(
          this.#unknown,
          `Sub-field ${element.name}.${id} repeats; the first occurrence is kept`,
          element.at,
          subWhere,
        );
        continue;
      }
      setField(value, id, text);
    }
    if (Object.hasOwn(fields, element.name)) {
      this.#structure(
        this.#unknown,
        `Composite field ${element.name} repeats; the first occurrence is kept`,
        element.at,
        where,
      );
      return;
    }
    if (element.name !== RESERVED_KEY) setField(fields, element.name, value);
  }

  /** The field's grammar definition; reports a field the record's grammar does not define. */
  #check(
    record: Open,
    defs: ReadonlyMap<string, Field> | undefined,
    id: string,
  ): Field | undefined {
    const def = defs?.get(id);
    // Fields of unknown records are not reported one by one: the record itself is.
    if (def === undefined && defs !== undefined) {
      this.#structure(this.#unknown, `Field ${id} is not defined in the grammar`, record.at, {
        recordId: record.name,
        field: id,
      });
    }
    return def;
  }

  /** Adds a plain value; a repeated field becomes a list. */
  #add(
    record: Open,
    fields: Record<string, FieldValue>,
    id: string,
    text: string,
    at: InputLocation = record.at,
  ): void {
    if (id === RESERVED_KEY) return;
    if (!Object.hasOwn(fields, id)) {
      setField(fields, id, text);
      return;
    }
    const existing = fields[id] as FieldValue;
    if (typeof existing === 'string') setField(fields, id, [existing, text]);
    else if (Array.isArray(existing)) existing.push(text);
    else {
      this.#structure(
        this.#unknown,
        `Field ${id} repeats a composite; the first occurrence is kept`,
        at,
        { recordId: record.name, field: id },
      );
    }
  }

  /** Grammar name of an element or attribute; a namespace the grammar lacks is reported. */
  #name(uri: string, local: string, qname: string, at: InputLocation): string {
    const name = this.#names.resolve(uri, local);
    if (name !== undefined) return name;
    this.#structure(
      this.#unknown,
      `Namespace of ${qname} is not declared in the grammar; the document's prefix is kept`,
      at,
    );
    return qname;
  }

  #here(): InputLocation {
    return this.#input.locate(this.#parser.position);
  }

  #structure(
    severity: ErrorSeverity,
    message: string,
    at: InputLocation,
    location: { recordId?: string; field?: string } = {},
  ): void {
    if (this.#full) return;
    if (this.issues.length >= MAX_XML_ISSUES) {
      const suppressed = this.#suppressed;
      if (suppressed === undefined) this.#suppressed = { count: 1, severity, at };
      else {
        suppressed.count++;
        if (severity === 'error') suppressed.severity = 'error';
      }
      return;
    }
    this.issues.push({
      code: 'PARSE_STRUCTURE',
      severity,
      message,
      ...location,
      segment: at.line,
      offset: at.offset,
    });
  }
}

const isBlank = (text: string): boolean => /^[ \t\r\n]*$/.test(text);

/** Tokenizes a whole document, optionally in chunks of `chunkSize` bytes. */
export function tokenizeXml(
  input: Uint8Array,
  grammar: GrammarDocument,
  chunkSize = input.length,
  limits: XmlLimits = {},
): XmlTokenizer {
  const tokenizer = new XmlTokenizer(grammar, limits);
  const size = Math.max(1, chunkSize);
  for (let at = 0; at < input.length; at += size) {
    tokenizer.write(input.subarray(at, at + size));
  }
  tokenizer.end();
  return tokenizer;
}
