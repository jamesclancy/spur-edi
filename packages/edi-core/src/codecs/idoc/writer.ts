// IDoc writer (WP-704, section 9 "Writer"): one line per record node. A control record is written
// from its tree fields; each data record gets `DOCNUM` from the control record before it, `SEGNUM`
// in order from 1, and `PSGNUM` and `HLEVEL` from the tree. Every line is padded to full width.
import type { ErrorCode } from '@spur/domain';
import { encodeOrThrow, findUnencodable } from '../../charset/index.ts';
import type { Issue } from '../../issues/index.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import type { FixedLayout, RecordLayout, Slot } from '../fixed/layout.ts';
import { fillValue } from '../fixed/pad.ts';
import { FIXED_LINE_FIELD } from '../fixed/reader.ts';
import { IssueLog } from '../issue-log.ts';
import {
  CONTROL_FIELDS,
  CONTROL_RECORD,
  CONTROL_WIDTH,
  DATA_HEADER,
  DATA_RECORD,
  DATA_WIDTH,
  type IdocField,
  SDATA_LENGTH,
  SDATA_START,
  TABNAM,
} from './records.ts';

const LINE_BREAK = /[\r\n]/;

interface Where {
  readonly recordId: string;
  readonly nodePath: string;
}

/** The segment a record hangs under: its `SEGNUM` (0 for none) and its own `HLEVEL`. */
interface Parent {
  readonly segnum: number;
  readonly level: number;
}

// SPEC-Q-845: a segment with no parent has PSGNUM 0 and HLEVEL 1.
const TOP: Parent = { segnum: 0, level: 0 };

export class IdocWriter {
  readonly #log = new IssueLog();
  readonly #layout: FixedLayout;
  readonly #lines: string[] = [];
  /** `DOCNUM` of the current IDoc (undefined before the first), and its last `SEGNUM`. */
  #docnum: string | undefined;
  #segnum = 0;

  constructor(layout: FixedLayout) {
    this.#layout = layout;
  }

  get issues(): Issue[] {
    return this.#log.issues;
  }

  /** Lines ended by LF (SPEC-Q-845), in the grammar charset. */
  write(tree: Node): Uint8Array {
    this.#children(tree.c ?? [], '', TOP);
    const text = this.#lines.map((line) => `${line}\n`).join('');
    return encodeOrThrow(text, this.#layout.charset, { allow: '\n' });
  }

  /** Children in order; `seen` counts records already named in the node paths. */
  #children(
    nodes: readonly Node[],
    path: string,
    parent: Parent,
    seen = new Map<string, number>(),
  ): void {
    for (const node of nodes) {
      const n = (seen.get(node.rec) ?? 0) + 1;
      seen.set(node.rec, n);
      const nodePath = path === '' ? `${node.rec}[${n}]` : `${path}/${node.rec}[${n}]`;
      if (node.c !== undefined) this.#group(node, nodePath, parent);
      else if (node.rec === CONTROL_RECORD) this.#control(node, { recordId: node.rec, nodePath });
      else this.#data(node, { recordId: node.rec, nodePath }, parent);
    }
  }

  /**
   * A group instance. Its first record, when it is a data segment, is the parent of the group's
   * other children (section 9: hierarchy from the tree). A group that starts with the control
   * record or another group adds no level.
   */
  #group(group: Node, path: string, parent: Parent): void {
    const [first, ...rest] = group.c ?? [];
    if (first === undefined || first.c !== undefined || first.rec === CONTROL_RECORD) {
      this.#children(group.c ?? [], path, parent);
      return;
    }
    const where = { recordId: first.rec, nodePath: `${path}/${first.rec}[1]` };
    const own = this.#data(first, where, parent);
    const level = { segnum: own, level: parent.level + 1 };
    this.#children(rest, path, level, new Map([[first.rec, 1]]));
  }

  #control(node: Node, where: Where): void {
    const line = blank(CONTROL_WIDTH);
    place(line, TABNAM, CONTROL_RECORD);
    for (const [id, value] of Object.entries(node.f)) {
      const field = Object.hasOwn(CONTROL_FIELDS, id) ? CONTROL_FIELDS[id] : undefined;
      if (field === undefined) {
        this.#issue('SERIALIZE_INVALID', `Field ${id} is not a control record field`, where, id);
        continue;
      }
      const text = this.#text(value, field, id, where);
      if (text !== undefined) place(line, field, text);
    }
    const docnum = node.f.DOCNUM;
    // An IDoc number missing or refused above leaves the data records' DOCNUM blank.
    this.#docnum = typeof docnum === 'string' && /^\d+$/.test(docnum) ? docnum : '';
    this.#segnum = 0;
    this.#lines.push(line.join(''));
  }

  /** Writes a data record and returns its `SEGNUM`. */
  #data(node: Node, where: Where, parent: Parent): number {
    const segnum = ++this.#segnum;
    const hlevel = parent.level + 1;
    if (this.#docnum === undefined) {
      this.#issue('SERIALIZE_INVALID', 'A data segment comes before any control record', where);
    }
    const record = this.#layout.byRec.get(node.rec);
    const line = blank(DATA_WIDTH);
    place(line, TABNAM, DATA_RECORD);
    const header: [IdocField, string | number | undefined][] = [
      [DATA_HEADER.DOCNUM, this.#docnum],
      [DATA_HEADER.SEGNUM, segnum],
      [DATA_HEADER.SEGNAM, record?.recordId ?? node.rec],
      [DATA_HEADER.PSGNUM, parent.segnum],
      [DATA_HEADER.HLEVEL, hlevel],
    ];
    for (const [field, value] of header) {
      if (value === undefined || value === '') continue;
      const text = this.#text(String(value), field, 'header', where, true);
      if (text !== undefined) place(line, field, text);
    }
    const sdata =
      record === undefined ? this.#unknown(node, where) : this.#sdata(node, record, where);
    if (sdata !== undefined) place(line, { start: SDATA_START, length: SDATA_LENGTH }, sdata);
    this.#lines.push(line.join(''));
    return segnum;
  }

  /** The segment data of a record the grammar defines: each field in its columns of `SDATA`. */
  #sdata(node: Node, record: RecordLayout, where: Where): string {
    const area = blank(SDATA_LENGTH);
    for (const [key, value] of Object.entries(node.f)) {
      const field = record.byId.get(key);
      if (field === undefined) {
        this.#issue('SERIALIZE_INVALID', `Field ${key} is not defined in the grammar`, where, key);
        continue;
      }
      if (field.slot !== undefined) {
        if (typeof value === 'string') this.#slot(field.slot, value, area, where);
        else this.#issue('SERIALIZE_INVALID', `Field ${key} must be a simple field`, where, key);
        continue;
      }
      if (typeof value !== 'object' || Array.isArray(value)) {
        this.#issue('SERIALIZE_INVALID', `Field ${key} must be a composite field`, where, key);
        continue;
      }
      for (const [sub, text] of Object.entries(value)) {
        const slot = field.subs.get(sub);
        const address = `${key}.${sub}`;
        if (slot === undefined) {
          const message = `Field ${address} is not defined in the grammar`;
          this.#issue('SERIALIZE_INVALID', message, where, address);
        } else this.#slot(slot, text, area, where);
      }
    }
    return area.join('');
  }

  #slot(slot: Slot, value: string, area: string[], where: Where): void {
    if (!this.#printable(value, slot.address, where)) return;
    const filled = fillValue(slot, value, this.#layout.decimalMark);
    if (filled.problem === 'tooLong') {
      const message = `Field ${slot.address} of record ${where.recordId} is longer than its ${slot.length} characters`;
      this.#issue('SERIALIZE_INVALID', message, where, slot.address);
    } else if (filled.problem === 'badNumber') {
      const message = `Field ${slot.address} of type ${slot.type} is not a valid number; written as given`;
      this.#issue('FIELD_INVALID', message, where, slot.address);
    }
    let at = slot.start;
    for (const char of filled.text) area[at++] = char;
  }

  /** A segment the grammar does not define: its segment data as read. */
  #unknown(node: Node, where: Where): string | undefined {
    const text = node.f[FIXED_LINE_FIELD];
    if (typeof text !== 'string') {
      this.#issue('SERIALIZE_INVALID', `Record ${node.rec} is not defined in the grammar`, where);
      return undefined;
    }
    const field = { start: SDATA_START, length: SDATA_LENGTH };
    return this.#text(text, field, FIXED_LINE_FIELD, where);
  }

  /** The column text of a value, or undefined (after an issue) when it cannot be written. */
  #text(
    value: FieldValue,
    field: IdocField,
    id: string,
    where: Where,
    engine = false,
  ): string | undefined {
    if (typeof value !== 'string') {
      this.#issue('SERIALIZE_INVALID', `Field ${id} must be a simple field`, where, id);
      return undefined;
    }
    if (!this.#printable(value, id, where)) return undefined;
    if (field.numeric && !/^\d+$/.test(value)) {
      this.#issue('SERIALIZE_INVALID', `Field ${id} must hold digits only`, where, id);
      return undefined;
    }
    if ([...value].length > field.length) {
      const name = engine ? `The ${id} value` : `Field ${id}`;
      const message = `${name} of record ${where.recordId} is longer than its ${field.length} characters`;
      this.#issue('SERIALIZE_INVALID', message, where, id);
      return undefined;
    }
    return field.numeric ? value.padStart(field.length, '0') : value;
  }

  #printable(value: string, id: string, where: Where): boolean {
    if (LINE_BREAK.test(value)) {
      this.#issue('SERIALIZE_INVALID', `Field ${id} holds a line break`, where, id);
      return false;
    }
    if (findUnencodable(value, this.#layout.charset).length > 0) {
      const message = `Field ${id} holds characters outside charset ${this.#layout.charset.id}`;
      this.#issue('FIELD_INVALID', message, where, id);
      return false;
    }
    return true;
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

const blank = (width: number): string[] => Array.from({ length: width }, () => ' ');

function place(line: string[], { start }: IdocField, text: string): void {
  let at = start - 1;
  for (const char of text) line[at++] = char;
}
