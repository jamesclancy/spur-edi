// XML writer (WP-107): grammar namespaces declared on the root, `@name` fields as attributes,
// grammar field order, pretty or compact output, and a prolog naming the output encoding.
// Characters the output charset cannot carry are reported through WP-103 (`FIELD_INVALID`,
// REQ-GRM-009) and written as character references, so the document stays lossless.
import type { Field, GrammarDocument, StructureNode } from '@spur/grammar';
import { type CharsetIssue, encode, encodeOrThrow, findUnencodable } from '../../charset/codec.ts';
import { CHARSET_TABLE, type Charset, resolveCharset } from '../../charset/table.ts';
import type { Issue } from '../../issues/index.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import { isQName, NamespaceTable } from './names.ts';

export interface XmlWriteOptions {
  /**
   * `true` indents by two spaces with one element per line; absent or `false` writes the compact
   * form (no insignificant whitespace), which is the canonical form for byte-equal round trips.
   */
  readonly pretty?: boolean;
}

interface Location {
  readonly recordId?: string;
  readonly nodePath?: string;
  readonly field?: string;
}

/** An element to write: a name, attributes, and either text or child elements. */
interface Element {
  readonly name: string;
  readonly attributes: ReadonlyArray<readonly [string, string]>;
  readonly text?: string;
  readonly children: readonly Element[];
}

/** Characters XML 1.0 can carry at all (production `Char`); others cannot even be referenced. */
const NOT_XML_CHAR = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

function collectGroups(nodes: readonly StructureNode[], into: Set<string>): Set<string> {
  for (const node of nodes) {
    if (node.group !== undefined) {
      into.add(node.group);
      collectGroups(node.children, into);
    }
  }
  return into;
}

/** The encoding name for the prolog: an IANA name, not an EDIFACT syntax id. */
function prologEncoding(cs: Charset): string {
  return CHARSET_TABLE[cs.id] === undefined ? cs.id : cs.encoding.toUpperCase();
}

export class XmlWriter {
  /** At most 1,000 issues, then one summary (Q-183). */
  readonly #log = new IssueLog();

  get issues(): Issue[] {
    return this.#log.issues;
  }

  readonly #grammar: GrammarDocument;
  readonly #names: NamespaceTable;
  readonly #groups: ReadonlySet<string>;
  readonly #charset: Charset;
  readonly #pretty: boolean;

  constructor(grammar: GrammarDocument, options: XmlWriteOptions = {}) {
    this.#grammar = grammar;
    this.#names = new NamespaceTable(grammar);
    this.#groups = collectGroups(grammar.structure ?? [], new Set());
    this.#charset = resolveCharset(grammar.syntax?.charset);
    this.#pretty = options.pretty === true;
  }

  /** Writes the document. */
  write(tree: Node): Uint8Array {
    const root: Element = {
      name: this.#grammar.syntax?.root ?? tree.rec,
      attributes: [...this.#names.byPrefix].map(([prefix, uri]) => [
        prefix === '' ? 'xmlns' : `xmlns:${prefix}`,
        uri,
      ]),
      children: this.#children(tree, ''),
    };
    const parts = [`<?xml version="1.0" encoding="${prologEncoding(this.#charset)}"?>`];
    if (this.#pretty) parts.push('\n');
    this.#element(root, '', parts);
    if (this.#pretty) parts.push('\n');
    const text = parts.join('');
    const result = encode(text, this.#charset);
    if (result.ok) return result.bytes;
    // Every value was checked above; only names outside a restricted repertoire (UNOA, X12
    // basic), which no XML grammar should choose, can still fail here.
    for (const issue of result.issues) {
      this.#log.push({ code: 'FIELD_INVALID', severity: 'error', message: issue.message });
    }
    return encodeOrThrow(withReferences(text, result.issues), this.#charset);
  }

  /** Elements for the children of the root or of a group instance; groups are not elements. */
  #children(node: Node, path: string): Element[] {
    const out: Element[] = [];
    const seen = new Map<string, number>();
    for (const child of node.c ?? []) {
      const index = (seen.get(child.rec) ?? 0) + 1;
      seen.set(child.rec, index);
      const childPath = path === '' ? `${child.rec}[${index}]` : `${path}/${child.rec}[${index}]`;
      // SPEC-Q-166: a group instance is flattened; its records are siblings in the document.
      if (this.#groups.has(child.rec) && Object.keys(child.f).length === 0) {
        out.push(...this.#children(child, childPath));
        continue;
      }
      const element = this.#record(child, childPath);
      if (element !== undefined) out.push(element);
    }
    return out;
  }

  #record(node: Node, nodePath: string): Element | undefined {
    const at = { recordId: node.rec, nodePath };
    if (!this.#nameOk(node.rec, at, false)) return undefined;
    const defs = this.#grammar.records?.[node.rec]?.fields ?? [];
    const order = [
      ...defs.map((def) => def.id).filter((id) => Object.hasOwn(node.f, id)),
      ...Object.keys(node.f).filter((id) => !defs.some((def) => def.id === id)),
    ];
    const byId = new Map<string, Field>(defs.map((def) => [def.id, def]));
    const attributes: Array<[string, string]> = [];
    const children: Element[] = [];
    for (const id of order) {
      const value = node.f[id] as FieldValue;
      const where = { ...at, field: id };
      if (id.startsWith('@')) {
        const name = id.slice(1);
        if (!this.#nameOk(name, where, true)) continue;
        if (typeof value !== 'string') {
          this.#issue(`Attribute field ${id} must be a single value`, where);
          continue;
        }
        attributes.push([name, this.#value(value, where, escapeAttribute)]);
        continue;
      }
      if (!this.#nameOk(id, where, false)) continue;
      children.push(...this.#field(id, value, byId.get(id), where));
    }
    // Unknown records parsed from other editypes may have children; they nest as elements.
    if (node.c !== undefined && node.c.length > 0) children.push(...this.#children(node, nodePath));
    return { name: node.rec, attributes, children };
  }

  #field(id: string, value: FieldValue, def: Field | undefined, at: Location): Element[] {
    if (typeof value === 'string') {
      return [{ name: id, attributes: [], text: this.#value(value, at), children: [] }];
    }
    if (Array.isArray(value)) {
      return value.map((item) => ({
        name: id,
        attributes: [],
        text: this.#value(item, at),
        children: [],
      }));
    }
    const subs = def?.composite ?? [];
    const order = [
      ...subs.map((sub) => sub.id).filter((sub) => Object.hasOwn(value, sub)),
      ...Object.keys(value).filter((key) => !subs.some((sub) => sub.id === key)),
    ];
    const attributes: Array<[string, string]> = [];
    const children: Element[] = [];
    for (const sub of order) {
      const text = value[sub] as string;
      const where = { ...at, field: `${id}.${sub}` };
      if (sub.startsWith('@')) {
        if (this.#nameOk(sub.slice(1), where, true)) {
          attributes.push([sub.slice(1), this.#value(text, where, escapeAttribute)]);
        }
      } else if (this.#nameOk(sub, where, false)) {
        children.push({ name: sub, attributes: [], text: this.#value(text, where), children: [] });
      }
    }
    return [{ name: id, attributes, children }];
  }

  /**
   * Checks a field value against XML and the output charset and escapes it with `escape`.
   * Characters the charset cannot carry become character references.
   */
  #value(text: string, at: Location, escaper: (text: string) => string = escapeText): string {
    let out = text;
    if (NOT_XML_CHAR.test(out)) {
      this.#issue(`Field ${at.field} holds characters XML cannot carry; they are left out`, at);
      out = Array.from(out)
        .filter((char) => !NOT_XML_CHAR.test(char))
        .join('');
    }
    const bad = findUnencodable(out, this.#charset);
    for (const issue of bad) {
      this.#issue(`Field ${at.field}: ${issue.message}; written as a character reference`, at);
    }
    // Escaping touches ASCII only, so the unencodable (non-ASCII) characters survive it.
    return withReferences(escaper(out), bad);
  }

  #nameOk(name: string, at: Location, attribute: boolean): boolean {
    if (isQName(name) && this.#names.canWrite(name)) return true;
    const kind = attribute ? 'attribute' : 'element';
    this.#issue(`${name} is not a valid XML ${kind} name for this grammar; not written`, at);
    return false;
  }

  #issue(message: string, at: Location): void {
    this.#log.push({ code: 'FIELD_INVALID', severity: 'error', message, ...at });
  }

  /** Appends an element; text and attribute values are already escaped. */
  #element(element: Element, pad: string, parts: string[]): void {
    const indent = this.#pretty ? '  ' : '';
    parts.push('<', element.name);
    for (const [name, value] of element.attributes) {
      parts.push(' ', name, '="', value, '"');
    }
    if (element.children.length === 0) {
      if (element.text === undefined || element.text === '') parts.push('/>');
      else parts.push('>', element.text, '</', element.name, '>');
      return;
    }
    parts.push('>');
    const inner = pad + indent;
    for (const child of element.children) {
      if (this.#pretty) parts.push('\n', inner);
      this.#element(child, inner, parts);
    }
    if (this.#pretty) parts.push('\n', pad);
    parts.push('</', element.name, '>');
  }
}

/** Replaces the reported characters with hexadecimal character references. */
function withReferences(text: string, issues: readonly CharsetIssue[]): string {
  if (issues.length === 0) return text;
  const chars = new Set(issues.map((issue) => issue.character));
  return Array.from(text)
    .map((char) =>
      chars.has(char) ? `&#x${(char.codePointAt(0) as number).toString(16).toUpperCase()};` : char,
    )
    .join('');
}

/** Text content: `&`, `<`, `>` escaped; CR as a reference, since parsers turn it into LF. */
export function escapeText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#xD;');
}

/**
 * Attribute values (double-quoted): `&`, `<`, `>` and both quotes escaped; tab, LF and CR as
 * references, since attribute value normalization would turn them into spaces.
 */
export function escapeAttribute(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/\t/g, '&#x9;')
    .replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;');
}
