// Renders a tree through a parsed template (Q-744 point 2, WP-706). Paths are relative to the
// current node; a path that matches nothing renders empty (Q-744 point 3). Values are inserted as
// text without escaping, and a value outside `syntax.charset` is a FIELD_INVALID issue and is
// left out (REQ-GRM-009). The tree is untrusted, so the output is capped in encoded bytes and the
// work of path selection is capped too; neither error quotes a value.
import { SpurError } from '@spur/domain';
import type { ParsedTemplate, TemplateNodePath, TemplatePart, TemplateValue } from '@spur/grammar';
import { type Charset, findUnencodable } from '../../charset/index.ts';
import type { Issue } from '../../issues/index.ts';
import { getField } from '../../path/fields.ts';
import { printFieldAddress } from '../../path/print.ts';
import { filterMatches } from '../../path/select.ts';
import type { Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';

/** Most bytes one rendered document may have, in its charset: 16 MiB (Q-944). */
export const MAX_TEMPLATE_OUTPUT_BYTES = 16 * 1024 * 1024;
/**
 * Most units of work one render may spend: each tag costs 1, each path step 1, each child a step
 * looks at 1, each filter checked on a child 1, and each node a value is looked up in 1. 20 million
 * take about a second.
 */
export const MAX_TEMPLATE_WORK = 20_000_000;

/** Code units of a value checked against the charset at a time. */
const CHARSET_SLICE = 256;

export interface TemplateLimits {
  readonly maxOutputBytes?: number;
  readonly maxWork?: number;
}

/**
 * Bytes per UTF-16 code unit in `encoding`, or `utf-8` for the exact UTF-8 count. Encodings not
 * known to be single-byte count 4, the most any charset spends on one character.
 */
function unitCost(encoding: string): number | 'utf-8' {
  const e = encoding.toLowerCase().replace(/[-_]/g, '');
  if (e === 'utf8') return 'utf-8';
  if (e.startsWith('utf16') || e.startsWith('ucs2')) return 2;
  if (/^(ascii|usascii|latin1|binary|iso8859\d+|windows125\d|cp125\d)$/.test(e)) return 1;
  return 4;
}

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else bytes += 3; // A surrogate pair is 2 units and 4 bytes, so 3 per unit is an upper bound.
  }
  return bytes;
}

export class TemplateRenderer {
  readonly #log = new IssueLog();
  readonly #charset: Charset;
  readonly #cost: number | 'utf-8';
  readonly #maxBytes: number;
  readonly #maxWork: number;
  readonly #chunks: string[] = [];
  #bytes = 0;
  #work = 0;

  constructor(charset: Charset, limits: TemplateLimits = {}) {
    this.#charset = charset;
    this.#cost = unitCost(charset.encoding);
    this.#maxBytes = limits.maxOutputBytes ?? MAX_TEMPLATE_OUTPUT_BYTES;
    this.#maxWork = limits.maxWork ?? MAX_TEMPLATE_WORK;
  }

  get issues(): Issue[] {
    return this.#log.issues;
  }

  /** The rendered text of `tree`; throws SERIALIZE_INVALID past a limit. */
  render(template: ParsedTemplate, tree: Node): string {
    this.#parts(template.parts, tree);
    return this.#chunks.join('');
  }

  #parts(parts: readonly TemplatePart[], context: Node): void {
    for (const part of parts) {
      this.#spend(1);
      switch (part.kind) {
        case 'text':
          this.#emit(part.text);
          break;
        case 'value': {
          const found = this.#value(part, context);
          if (found !== undefined) this.#insert(found.value, found.node, part);
          break;
        }
        case 'if':
          if (this.#value(part, context) !== undefined) this.#parts(part.body, context);
          break;
        case 'each':
          for (const node of this.#select(context, part.path)) this.#parts(part.body, node);
          break;
      }
    }
  }

  /**
   * The first non-empty value of the field among the nodes at the path, in document order.
   * Q-944: `if` is true exactly when this finds a value.
   */
  #value(v: TemplateValue, context: Node): { value: string; node: Node } | undefined {
    const nodes = v.path.steps.length === 0 ? [context] : this.#select(context, v.path);
    for (const node of nodes) {
      this.#spend(1);
      const value = getField(node, v.field);
      if (value !== null && value !== '') return { value, node };
    }
    return undefined;
  }

  /** Section 9 selection (filters, then the index), counting the children looked at. */
  #select(context: Node, path: TemplateNodePath): Node[] {
    let current = [context];
    for (const step of path.steps) {
      const next: Node[] = [];
      for (const parent of current) {
        const children = parent.c ?? [];
        this.#spend(1);
        const matches: Node[] = [];
        for (const child of children) {
          // Each child looked at costs 1, and each filter checked on it 1 more.
          this.#spend(1);
          if (child.rec !== step.name) continue;
          let pass = true;
          for (const filter of step.filters) {
            this.#spend(1);
            if (!filterMatches(child, filter)) {
              pass = false;
              break;
            }
          }
          if (pass) matches.push(child);
        }
        if (step.index === undefined) {
          for (const match of matches) next.push(match);
        } else {
          const pick = step.index === 'last' ? matches.at(-1) : matches[step.index - 1];
          if (pick !== undefined) next.push(pick);
        }
      }
      current = next;
    }
    return current;
  }

  #insert(value: string, node: Node, v: TemplateValue): void {
    // The charset check reads the whole value, which need not be written, so it costs work too.
    this.#spend(value.length);
    if (this.#encodable(value)) {
      this.#emit(value);
      return;
    }
    const field = printFieldAddress(v.field);
    this.#log.push({
      code: 'FIELD_INVALID',
      severity: 'error',
      message: `Field ${field} of record ${node.rec} holds characters outside charset ${this.#charset.id}`,
      recordId: node.rec,
      field,
    });
  }

  /** Checked in slices, so a long value of bad characters cannot allocate one issue per character. */
  #encodable(value: string): boolean {
    for (let start = 0; start < value.length; ) {
      let end = start + CHARSET_SLICE;
      // Never cut between the two halves of a surrogate pair.
      const last = value.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end += 1;
      if (findUnencodable(value.slice(start, end), this.#charset).length > 0) return false;
      start = end;
    }
    return true;
  }

  #emit(text: string): void {
    if (text === '') return;
    this.#bytes += this.#cost === 'utf-8' ? utf8Bytes(text) : text.length * this.#cost;
    if (this.#bytes > this.#maxBytes) {
      throw new SpurError(
        'SERIALIZE_INVALID',
        `The rendered template is larger than ${this.#maxBytes} bytes in charset ${this.#charset.id}`,
        { details: { limit: this.#maxBytes, charset: this.#charset.id } },
      );
    }
    this.#chunks.push(text);
  }

  #spend(units: number): void {
    this.#work += units;
    if (this.#work > this.#maxWork) {
      throw new SpurError(
        'SERIALIZE_INVALID',
        `Rendering the template needs more than ${this.#maxWork} steps`,
        { details: { limit: this.#maxWork } },
      );
    }
  }
}
