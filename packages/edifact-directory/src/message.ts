// Parser for one message file of the message directory (TRMD), e.g. ORDERS_D.96A.
// It reads the message name (CONTENTS block), the identification block (Message Type,
// Version, Release), section 1.1 Functional definition, the segment and segment group
// clarifications of section 4.1, and the segment table of section 4.3.1, in which group
// lines read `0080       ───── Segment group 1  ──── C   10───┐` and segment lines close
// groups with `┘` or `┴`.
import { SpurError } from '@spur/domain';
import type { Status } from './directory.ts';
import { joinParagraphs } from './text.ts';

export interface SegmentNode {
  kind: 'segment';
  position: string;
  tag: string;
  name: string;
  status: Status;
  repeat: number;
}

export interface GroupNode {
  kind: 'group';
  position: string;
  number: number;
  status: Status;
  repeat: number;
  children: TableNode[];
}

export type TableNode = SegmentNode | GroupNode;

export interface MessageDef {
  type: string;
  version: string;
  release: string;
  agency: string;
  name: string;
  description?: string;
  /** Section 4.1 text by segment table position. */
  clarifications: Map<string, string>;
  structure: TableNode[];
}

const fail = (file: string, message: string): never => {
  throw new SpurError('PARSE_SYNTAX', `${file}: ${message}`, { details: { file } });
};

const IDENT = /^\s+(Message Type|Version|Release|Contr\. Agency)\s*:\s*(\S+)\s*$/;
const HEADING = /^\d+(?:\.\d+)*\.?\s+\S/;
const IND = '[+*#|X-]';
const GROUP_LINE = new RegExp(
  `^(\\d{4})\\s*${IND}?\\s+─+\\s*Segment group\\s+(\\d+)\\s*─+\\s+([MC])\\s+(\\d+)[─┐│\\s]*$`,
);
const SEGMENT_LINE = new RegExp(
  `^(\\d{4})\\s*${IND}?\\s+([A-Z]{3})\\s+(\\S.*?)\\s+([MC])\\s+(\\d+)([─┘┴│\\s]*)$`,
);
const CLARIFY_GROUP = new RegExp(`^(\\d{4})\\s*${IND}?\\s+Segment group\\s+\\d+:\\s*(.*)$`);
const CLARIFY_SEGMENT = new RegExp(`^(\\d{4})\\s*${IND}?\\s+[A-Z]{3},\\s+\\S.*$`);

function lastIndex(lines: readonly string[], test: RegExp): number {
  for (let i = lines.length - 1; i >= 0; i--) if (test.test(lines[i] as string)) return i;
  return -1;
}

/** Paragraphs of an indented text block from `start` up to a line that `end` accepts. */
function paragraphsUntil(
  lines: readonly string[],
  start: number,
  end: (line: string) => boolean,
): string[][] {
  const paragraphs: string[][] = [[]];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] as string;
    if (end(line)) break;
    if (line.trim() === '') paragraphs.push([]);
    else paragraphs[paragraphs.length - 1]?.push(line);
  }
  return paragraphs;
}

function readName(lines: readonly string[], file: string): string {
  const contents = lines.findIndex((l) => l.trim() === 'CONTENTS');
  const name = lines.slice(contents + 1).find((l) => l.trim() !== '');
  if (contents < 0 || name === undefined)
    return fail(file, 'no CONTENTS block with the message name');
  return name.trim();
}

function readClarifications(
  lines: readonly string[],
  from: number,
  to: number,
): Map<string, string> {
  const out = new Map<string, string>();
  const isEntry = (l: string): boolean => CLARIFY_GROUP.test(l) || CLARIFY_SEGMENT.test(l);
  for (let i = from; i < to; i++) {
    const line = lines[i] as string;
    const group = CLARIFY_GROUP.exec(line);
    if (group === null && !CLARIFY_SEGMENT.test(line)) continue;
    let start = i + 1;
    // A group's segment list may wrap: `LIN-PIA-...-GIN-GIR-` continues on the next line.
    if (group !== null && (group[2] as string).trim().endsWith('-')) {
      while (start < to && (lines[start] as string).trim().endsWith('-')) start++;
      start++;
    }
    const text = joinParagraphs(
      paragraphsUntil(lines.slice(0, to), start, (l) => isEntry(l) || HEADING.test(l)),
    );
    if (text !== '') out.set(line.slice(0, 4), text);
  }
  return out;
}

function readTable(lines: readonly string[], from: number, file: string): TableNode[] {
  const root: TableNode[] = [];
  const stack: GroupNode[] = [];
  const children = (): TableNode[] => stack[stack.length - 1]?.children ?? root;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i] as string;
    const group = GROUP_LINE.exec(line);
    if (group !== null) {
      const node: GroupNode = {
        kind: 'group',
        position: group[1] as string,
        number: Number(group[2]),
        status: group[3] as Status,
        repeat: Number(group[4]),
        children: [],
      };
      children().push(node);
      stack.push(node);
      continue;
    }
    const segment = SEGMENT_LINE.exec(line);
    if (segment === null) {
      if (/^\d{4}\s.*\s[MC]\s+\d+/.test(line))
        fail(file, `cannot read segment table line "${line.trim()}"`);
      continue;
    }
    children().push({
      kind: 'segment',
      position: segment[1] as string,
      tag: segment[2] as string,
      name: (segment[3] as string).trim(),
      status: segment[4] as Status,
      repeat: Number(segment[5]),
    });
    const closes = [...(segment[6] as string)].filter((c) => c === '┘' || c === '┴').length;
    for (let c = 0; c < closes; c++) {
      if (stack.pop() === undefined)
        fail(file, `segment table closes a group that is not open at ${segment[1]}`);
    }
  }
  if (stack.length > 0)
    fail(file, `segment table leaves segment group ${stack[stack.length - 1]?.number} open`);
  if (root.length === 0) fail(file, 'empty segment table');
  return root;
}

/** The identification block of a message file (Message Type, Version, Release, agency). */
export function messageIdentification(text: string): Record<string, string> {
  const ident: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = IDENT.exec(line);
    if (match !== null && ident[match[1] as string] === undefined)
      ident[match[1] as string] = match[2] as string;
  }
  return ident;
}

export function parseMessageFile(text: string, file = 'message'): MessageDef {
  const lines = text.split('\n');
  const ident = messageIdentification(text);
  const type = ident['Message Type'];
  const version = ident.Version;
  const release = ident.Release;
  if (type === undefined || version === undefined || release === undefined) {
    return fail(file, 'no Message Type, Version and Release block');
  }
  const table = lastIndex(lines, /^4\.3\.1\s+Segment table/i);
  if (table < 0) return fail(file, 'no 4.3.1 Segment table');
  const clarify = lastIndex(lines.slice(0, table), /^4\.1\s+\S/);
  const functional = lines.findIndex((l) => /^1\.1\s+Functional definition/i.test(l));
  const def: MessageDef = {
    type,
    version,
    release,
    agency: ident['Contr. Agency'] ?? 'UN',
    name: readName(lines, file),
    clarifications: clarify < 0 ? new Map() : readClarifications(lines, clarify + 1, table),
    structure: readTable(lines, table + 1, file),
  };
  if (functional >= 0) {
    const description = joinParagraphs(
      paragraphsUntil(lines, functional + 1, (l) => HEADING.test(l)),
    );
    if (description !== '') def.description = description;
  }
  return def;
}
