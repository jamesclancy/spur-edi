// Parsers for the UNECE UN/EDIFACT directory files, batch directory layout of D.96A:
// TRED (data elements), TRCD (composites), TRSD (segments), UNCL/UNSL (code lists).
// Entries are separated by a line of `─`; each starts with its tag and name.
import { SpurError } from '@spur/domain';
import { isRepresentation } from './repr.ts';
import { blockText, indentOf, readBlocks, splitEntries, stripIndicator } from './text.ts';

export type Status = 'M' | 'C';

export interface ElementDef {
  id: string;
  name: string;
  description?: string;
  note?: string;
  repr: string;
}

export interface ComponentRef {
  id: string;
  name: string;
  status: Status;
  repr: string;
}

export interface CompositeDef {
  id: string;
  name: string;
  description?: string;
  /** A `Note:` block after the components (D.01B). */
  note?: string;
  components: ComponentRef[];
}

export interface SegmentElementRef {
  id: string;
  name: string;
  status: Status;
  /** Set for simple data elements. */
  repr?: string;
  /** Set for composites. */
  components?: ComponentRef[];
  /** Repeat count, when the directory gives one above 1 (D.01B). */
  repeat?: number;
}

export interface SegmentDef {
  tag: string;
  name: string;
  description?: string;
  /** A `Note:` block after the data elements (D.01B). */
  note?: string;
  elements: SegmentElementRef[];
}

export interface CodeDef {
  code: string;
  name: string;
  description?: string;
}

export interface CodeListDef {
  id: string;
  name: string;
  description?: string;
  codes: CodeDef[];
}

const fail = (file: string, message: string): never => {
  throw new SpurError('PARSE_SYNTAX', `${file}: ${message}`, { details: { file } });
};

/**
 * First non-blank line of an entry, matched against `header`. The first chunk is the file's
 * preamble and empty chunks are skipped (undefined); any other entry must match.
 */
function entryHeader(
  lines: readonly string[],
  header: RegExp,
  index: number,
  file: string,
): RegExpExecArray | undefined {
  const first = lines.map(stripIndicator).find((l) => l.trim() !== '');
  if (first === undefined) return undefined;
  const match = header.exec(first);
  if (match === null && index > 0) return fail(file, `cannot read entry header "${first.trim()}"`);
  return match ?? undefined;
}

const ELEMENT_HEADER = /^\s*(?:[+*#|X-]{1,3}\s+)?(\d{4})\s{2,}(\S.*?)(?:\s+\[[A-Z]\])?$/;
// D.01B puts a single blank between a composite's id and its name; D.96A puts two or more.
const COMPOSITE_HEADER = /^\s*(?:[+*#|X-]{1,3}\s+)?([A-Z]\d{3})\s+(\S.*)$/;
const SEGMENT_HEADER = /^\s*(?:[+*#|X-]{1,3}\s+)?([A-Z]{3})\s{2,}(\S.*)$/;

/**
 * Splits `name  M  an..3` (or `NAME  C` for a composite) at the status column. A long name may
 * leave a single blank before the status when a representation follows. D.01B segment lines
 * add a repeat count after the status (`NAME  M  1 an..35`, `NAME  C  1`).
 */
const STATUS_TAIL =
  /^(.*?\S)(?:\s+([MC])(?:\s+(\d+))?\s+((?:an|a|n)(?:\.\.)?\d+)|\s{2,}([MC])(?:\s+(\d+))?)$/;

/** TRED: data element directory. */
export function parseElementDirectory(text: string, file = 'TRED'): Map<string, ElementDef> {
  const out = new Map<string, ElementDef>();
  for (const [index, lines] of splitEntries(text).entries()) {
    const header = entryHeader(lines, ELEMENT_HEADER, index, file);
    if (header === undefined) continue;
    const { blocks } = readBlocks(
      lines.slice(lines.findIndex((l) => l.trim() !== '') + 1),
      () => false,
    );
    const repr = blockText(blocks, 'Repr');
    const id = header[1] as string;
    if (repr === undefined || !isRepresentation(repr))
      fail(file, `element ${id} has no valid Repr`);
    const def: ElementDef = { id, name: (header[2] as string).trim(), repr: repr as string };
    const description = blockText(blocks, 'Desc');
    if (description !== undefined) def.description = description;
    const note = blockText(blocks, 'Note');
    if (note !== undefined) def.note = note;
    out.set(id, def);
  }
  return out;
}

const NOTE_LINE = /^\s*Note:/;

/** The text of a `Note:` block that closes an entry, from `lines[from]` to the entry's end. */
const trailingNote = (lines: readonly string[], from: number): string | undefined =>
  blockText(readBlocks(lines.slice(from), () => false).blocks, 'Note');

/** A wrapped name continues on a line indented at least this far, after its status line. */
const NAME_CONTINUATION = 10;

const COMPOSITE_COMPONENT = /^(\d{3})\s+(?:[+*#|X-]{1,3}\s+)?(\d{4})\s+(\S.*)$/;

/**
 * Joins a line that does not yet end in a status column with the following lines, for names
 * the directory wraps. Returns the parsed tail and the index of the last line used.
 */
function readStatusLine(
  lines: readonly string[],
  index: number,
  first: string,
  file: string,
): { name: string; status: Status; repr?: string; repeat?: number; last: number } {
  let text = first;
  let last = index;
  for (;;) {
    const match = STATUS_TAIL.exec(text.trimEnd());
    if (match !== null) {
      const repeat = match[3] ?? match[6];
      return {
        name: (match[1] as string).trim(),
        status: (match[2] ?? match[5]) as Status,
        last,
        ...(match[4] === undefined ? {} : { repr: match[4] }),
        ...(repeat === undefined ? {} : { repeat: Number(repeat) }),
      };
    }
    const next = lines[last + 1];
    if (next === undefined || next.trim() === '' || last - index >= 2) {
      return fail(file, `cannot read status and representation from "${first.trim()}"`);
    }
    last++;
    text = `${text.trimEnd()} ${next.trim()}`;
  }
}

function requireRepr(
  file: string,
  id: string,
  line: { name: string; status: Status; repr?: string },
): ComponentRef {
  if (line.repr === undefined) return fail(file, `component ${id} has no representation`);
  return { id, name: line.name, status: line.status, repr: line.repr };
}

/** TRCD: composite data element directory. */
export function parseCompositeDirectory(text: string, file = 'TRCD'): Map<string, CompositeDef> {
  const out = new Map<string, CompositeDef>();
  for (const [index, lines] of splitEntries(text).entries()) {
    const header = entryHeader(lines, COMPOSITE_HEADER, index, file);
    if (header === undefined) continue;
    const body = lines.slice(lines.findIndex((l) => l.trim() !== '') + 1).map(stripIndicator);
    const { blocks, rest } = readBlocks(body, (l) => COMPOSITE_COMPONENT.test(l.trimStart()));
    const id = header[1] as string;
    const components: ComponentRef[] = [];
    let note: string | undefined;
    for (let i = rest; i < body.length; i++) {
      const line = body[i] as string;
      if (line.trim() === '') continue;
      if (NOTE_LINE.test(line)) {
        note = trailingNote(body, i);
        break;
      }
      const match = COMPOSITE_COMPONENT.exec(line.trimStart());
      const previous = components[components.length - 1];
      if (match === null && previous !== undefined && indentOf(line) >= NAME_CONTINUATION) {
        previous.name = `${previous.name} ${line.trim()}`;
        continue;
      }
      if (match === null) fail(file, `composite ${id}: unexpected line "${line.trim()}"`);
      const status = readStatusLine(body, i, match?.[3] as string, file);
      i = status.last;
      components.push(requireRepr(file, match?.[2] as string, status));
    }
    if (components.length === 0) fail(file, `composite ${id} has no components`);
    const def: CompositeDef = { id, name: (header[2] as string).trim(), components };
    const description = blockText(blocks, 'Desc');
    if (description !== undefined) def.description = description;
    if (note !== undefined) def.note = note;
    out.set(id, def);
  }
  return out;
}

const SEGMENT_ELEMENT = /^(\d{3})\s+(?:[+*#|X-]{1,3}\s+)?([A-Z0-9]\d{3})\s+(\S.*)$/;
const SEGMENT_COMPONENT = /^\s+(?:[+*#|X-]{1,3}\s+)?(\d{4})\s+(\S.*)$/;

/** TRSD: segment directory. Composites list their components under the composite line. */
export function parseSegmentDirectory(text: string, file = 'TRSD'): Map<string, SegmentDef> {
  const out = new Map<string, SegmentDef>();
  for (const [index, lines] of splitEntries(text).entries()) {
    const header = entryHeader(lines, SEGMENT_HEADER, index, file);
    if (header === undefined) continue;
    const body = lines.slice(lines.findIndex((l) => l.trim() !== '') + 1).map(stripIndicator);
    const { blocks, rest } = readBlocks(body, (l) => SEGMENT_ELEMENT.test(l.trimStart()));
    const tag = header[1] as string;
    const elements: SegmentElementRef[] = [];
    let note: string | undefined;
    for (let i = rest; i < body.length; i++) {
      const line = body[i] as string;
      if (line.trim() === '') continue;
      if (NOTE_LINE.test(line)) {
        note = trailingNote(body, i);
        break;
      }
      const element = SEGMENT_ELEMENT.exec(line.trimStart());
      if (element !== null && indentOf(line) <= 1) {
        const status = readStatusLine(body, i, element[3] as string, file);
        i = status.last;
        const ref: SegmentElementRef = {
          id: element[2] as string,
          name: status.name,
          status: status.status,
        };
        if (status.repr !== undefined) ref.repr = status.repr;
        else ref.components = [];
        if (status.repeat !== undefined && status.repeat > 1) ref.repeat = status.repeat;
        elements.push(ref);
        continue;
      }
      const component = SEGMENT_COMPONENT.exec(line);
      const owner = elements[elements.length - 1];
      const previous = owner?.components?.[owner.components.length - 1] ?? owner;
      if (component === null && previous !== undefined && indentOf(line) >= NAME_CONTINUATION) {
        previous.name = `${previous.name} ${line.trim()}`;
        continue;
      }
      if (component === null || owner?.components === undefined) {
        return fail(file, `segment ${tag}: unexpected line "${line.trim()}"`);
      }
      const status = readStatusLine(body, i, component[2] as string, file);
      i = status.last;
      owner.components.push(requireRepr(file, component[1] as string, status));
    }
    for (const element of elements) {
      if (element.components?.length === 0)
        fail(file, `segment ${tag}: composite ${element.id} has no components`);
    }
    const def: SegmentDef = { tag, name: (header[2] as string).trim(), elements };
    const description = blockText(blocks, 'Function');
    if (description !== undefined) def.description = description;
    if (note !== undefined) def.note = note;
    out.set(tag, def);
  }
  return out;
}

/**
 * A code line: the code ends before column 10 and its name starts in column 10 (0-based),
 * as in `        1 Test certificate` or `   UNOA   Basic character set A`. Deeper lines
 * are descriptions; lines starting exactly in column 10 continue a wrapped name.
 */
const CODE_LINE = /^(\s{1,9})(\S+)(\s+)(\S.*)$/;
const NAME_COLUMN = 10;

function codeLine(line: string): { code: string; name: string } | undefined {
  const match = CODE_LINE.exec(line);
  if (match === null) return undefined;
  const nameStart =
    (match[1] as string).length + (match[2] as string).length + (match[3] as string).length;
  return nameStart === NAME_COLUMN
    ? { code: match[2] as string, name: match[4] as string }
    : undefined;
}

/** UNCL and UNSL: code lists, one entry per coded data element. */
export function parseCodeListDirectory(text: string, file = 'UNCL'): Map<string, CodeListDef> {
  const out = new Map<string, CodeListDef>();
  for (const [index, lines] of splitEntries(text).entries()) {
    const header = entryHeader(lines, ELEMENT_HEADER, index, file);
    if (header === undefined) continue;
    const body = lines.slice(lines.findIndex((l) => l.trim() !== '') + 1).map(stripIndicator);
    const { blocks, rest } = readBlocks(
      body,
      (l, inBlock) => !inBlock && codeLine(l) !== undefined,
    );
    const id = header[1] as string;
    const codes: { code: string; name: string; description: string[][] }[] = [];
    let blank = false;
    for (let i = rest; i < body.length; i++) {
      const line = body[i] as string;
      if (line.trim() === '') {
        blank = true;
        continue;
      }
      const code = codeLine(line);
      const current = codes[codes.length - 1];
      if (code !== undefined) {
        codes.push({ code: code.code, name: code.name.trim(), description: [[]] });
      } else if (current === undefined || indentOf(line) < NAME_COLUMN) {
        return fail(file, `code list ${id}: unexpected line "${line.trim()}"`);
      } else if (indentOf(line) === NAME_COLUMN && current.description.flat().length === 0) {
        current.name = `${current.name} ${line.trim()}`;
      } else {
        if (blank && current.description.flat().length > 0) current.description.push([]);
        current.description[current.description.length - 1]?.push(line);
      }
      blank = false;
    }
    const def: CodeListDef = {
      id,
      name: (header[2] as string).trim(),
      codes: codes.map(({ code, name, description }) => {
        const text = description
          .map((p) => p.map((l) => l.trim()).join(' '))
          .filter((p) => p !== '');
        return text.length === 0 ? { code, name } : { code, name, description: text.join('\n\n') };
      }),
    };
    const description = blockText(blocks, 'Desc');
    if (description !== undefined) def.description = description;
    out.set(id, def);
  }
  return out;
}
