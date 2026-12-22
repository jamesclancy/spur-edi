// Fixed-width writer (WP-105): one line per record node, each field padded and aligned in its
// columns, the record id value at `syntax.recordId`. Nothing is truncated: a value that does not
// fit is an issue and its columns stay blank (REQ-GRM-010).
import type { ErrorCode } from '@spur/domain';
import { encodeOrThrow, findUnencodable, leadingBomIssue } from '../../charset/index.ts';
import type { Issue } from '../../issues/index.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import type { FixedLayout, LayoutField, Slot } from './layout.ts';
import { fillValue } from './pad.ts';
import { FIXED_LINE_FIELD } from './reader.ts';

export type LineEnding = '\n' | '\r\n';

const LINE_BREAK = /[\r\n]/;

interface Where {
  readonly recordId: string;
  readonly nodePath: string;
}

/** Writes a tree as fixed-width lines, each ended by `lineEnding`, in the grammar's charset. */
export class FixedWriter {
  /** At most 1,000 issues, then one summary (Q-183). */
  readonly #log = new IssueLog();

  get issues(): Issue[] {
    return this.#log.issues;
  }

  readonly #layout: FixedLayout;
  readonly #lines: string[] = [];

  constructor(layout: FixedLayout) {
    this.#layout = layout;
  }

  write(tree: Node, lineEnding: LineEnding): Uint8Array {
    this.#container(tree, '');
    const text = this.#lines.map((line) => `${line}${lineEnding}`).join('');
    // Every value was checked against the charset; pad characters and the record id come from
    // the grammar, so a failure here is a grammar fault and throws FIELD_INVALID.
    return encodeOrThrow(text, this.#layout.charset, { allow: lineEnding });
  }

  /** The root or a group instance: its children in order, record nodes as lines. */
  #container(node: Node, path: string): void {
    const seen = new Map<string, number>();
    for (const child of node.c ?? []) {
      const n = (seen.get(child.rec) ?? 0) + 1;
      seen.set(child.rec, n);
      const childPath = path === '' ? `${child.rec}[${n}]` : `${path}/${child.rec}[${n}]`;
      if (child.c !== undefined) this.#container(child, childPath);
      else this.#record(child, childPath);
    }
  }

  #record(node: Node, nodePath: string): void {
    const where = { recordId: node.rec, nodePath };
    const record = this.#layout.byRec.get(node.rec);
    if (record === undefined) {
      this.#unknown(node, where);
      return;
    }
    const line: string[] = Array.from({ length: record.width }, () => ' ');
    for (const [key, value] of Object.entries(node.f)) {
      const field = record.byId.get(key);
      if (field === undefined) {
        this.#issue('SERIALIZE_INVALID', `Field ${key} is not defined in the grammar`, where, key);
        continue;
      }
      this.#field(field, value, line, where);
    }
    // Columns of fields without a value are blank.
    for (const field of record.fields) {
      const value = Object.hasOwn(node.f, field.id) ? node.f[field.id] : undefined;
      if (field.slot !== undefined && value === undefined) this.#blank(field.slot, line);
      if (field.subs === undefined) continue;
      for (const [sub, slot] of field.subs) {
        if (typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, sub)) {
          this.#blank(slot, line);
        }
      }
    }
    // The record id goes last, so the line is always read back as this record.
    this.#place(line, this.#layout.idStart, record.recordId);
    this.#lines.push(line.join(''));
  }

  #field(field: LayoutField, value: FieldValue, line: string[], where: Where): void {
    if (Array.isArray(value)) {
      this.#issue(
        'SERIALIZE_INVALID',
        `Field ${field.id} repeats; fixed-width fields hold one value`,
        where,
        field.id,
      );
      return;
    }
    if (field.slot !== undefined) {
      if (typeof value !== 'string') {
        this.#issue(
          'SERIALIZE_INVALID',
          `Field ${field.id} must be a simple field`,
          where,
          field.id,
        );
        return;
      }
      this.#value(field.slot, value, line, where);
      return;
    }
    if (typeof value === 'string') {
      this.#issue(
        'SERIALIZE_INVALID',
        `Field ${field.id} must be a composite field`,
        where,
        field.id,
      );
      return;
    }
    for (const [sub, text] of Object.entries(value)) {
      const slot = field.subs.get(sub);
      if (slot === undefined) {
        const address = `${field.id}.${sub}`;
        this.#issue(
          'SERIALIZE_INVALID',
          `Field ${address} is not defined in the grammar`,
          where,
          address,
        );
        continue;
      }
      this.#value(slot, text, line, where);
    }
  }

  #value(slot: Slot, value: string, line: string[], where: Where): void {
    if (LINE_BREAK.test(value)) {
      this.#issue(
        'SERIALIZE_INVALID',
        `Field ${slot.address} holds a line break`,
        where,
        slot.address,
      );
      this.#blank(slot, line);
      return;
    }
    if (findUnencodable(value, this.#layout.charset).length > 0) {
      this.#issue(
        'FIELD_INVALID',
        `Field ${slot.address} holds characters outside charset ${this.#layout.charset.id}`,
        where,
        slot.address,
      );
      this.#blank(slot, line);
      return;
    }
    const filled = fillValue(slot, value, this.#layout.decimalMark);
    // The record id is placed last, so a field in its columns never starts the document.
    const first = this.#startsDocument(slot.start) && this.#layout.idStart !== 0;
    if (first && leadingBomIssue(filled.text, this.#layout.charset)) {
      this.#bomIssue(slot.address, where);
      this.#blank(slot, line);
      return;
    }
    if (filled.problem === 'tooLong') {
      this.#issue(
        'SERIALIZE_INVALID',
        `Field ${slot.address} of record ${where.recordId} is longer than its ${slot.length} characters`,
        where,
        slot.address,
      );
    } else if (filled.problem === 'badNumber') {
      this.#issue(
        'FIELD_INVALID',
        `Field ${slot.address} of type ${slot.type} is not a valid number; written as given`,
        where,
        slot.address,
      );
    }
    this.#place(line, slot.start, filled.text);
  }

  /**
   * Blank columns: spaces whatever the pad character, so a missing or rejected value reads back as
   * no value, never as an invented one such as zero (SPEC-Q-162).
   */
  #blank(slot: Slot, line: string[]): void {
    this.#place(line, slot.start, ' '.repeat(slot.length));
  }

  #place(line: string[], start: number, text: string): void {
    let at = start;
    for (const char of text) line[at++] = char;
  }

  /** A record the grammar does not define: written back from its whole-line field when it has one. */
  #unknown(node: Node, where: Where): void {
    const text = node.f[FIXED_LINE_FIELD];
    if (typeof text !== 'string' || !Object.hasOwn(node.f, FIXED_LINE_FIELD)) {
      this.#issue('SERIALIZE_INVALID', `Record ${node.rec} is not defined in the grammar`, where);
      return;
    }
    if (LINE_BREAK.test(text)) {
      this.#issue(
        'SERIALIZE_INVALID',
        `Record ${node.rec} holds a line break`,
        where,
        FIXED_LINE_FIELD,
      );
      return;
    }
    if (findUnencodable(text, this.#layout.charset).length > 0) {
      this.#issue(
        'FIELD_INVALID',
        `Record ${node.rec} holds characters outside charset ${this.#layout.charset.id}`,
        where,
        FIXED_LINE_FIELD,
      );
      return;
    }
    if (this.#startsDocument(0) && leadingBomIssue(text, this.#layout.charset)) {
      this.#bomIssue(FIXED_LINE_FIELD, where);
      return;
    }
    this.#lines.push(text);
  }

  /** Whether column `start` of the line being written is the first character of the document. */
  #startsDocument(start: number): boolean {
    return this.#lines.length === 0 && start === 0;
  }

  /** SPEC-Q-209: a leading U+FEFF would read back as a byte order mark, so it is not written. */
  #bomIssue(field: string, where: Where): void {
    this.#issue(
      'FIELD_INVALID',
      `Field ${field} starts the document with U+FEFF, which would be read back as a byte order mark in charset ${this.#layout.charset.id}`,
      where,
      field,
    );
  }

  #issue(code: ErrorCode, message: string, where: Where, field?: string): void {
    this.#log.push({
      code,
      severity: 'error',
      message,
      ...where,
      ...(field === undefined ? {} : { field }),
    });
  }
}
