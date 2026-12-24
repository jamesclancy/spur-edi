// Envelope-aware segment trees of X12 and EDIFACT files for the semantic compare and the control
// number checks (specs/holdout-format.md "Compare rules", "Outbound checks").
// SPEC-Q-285 point 3: the trees are built from the separators the file declares, not from the
// outbound leg's grammar; values are compared as text with trailing empty components and
// elements dropped (REQ-GRM-010).

/** One segment: its tag and its elements, each a list of components. */
export interface Segment {
  tag: string;
  elements: string[][];
}

export interface EdiFile {
  editype: 'x12' | 'edifact';
  /** EDIFACT: the UNA service string advice, when present (compared, format "Compare rules"). */
  una?: string;
  segments: Segment[];
}

const trimEnd = <T>(list: T[], empty: (v: T) => boolean): T[] => {
  let end = list.length;
  while (end > 0 && empty(list[end - 1] as T)) end--;
  return list.slice(0, end);
};

/**
 * Splits `text` at `by`, honouring the release character. `resolve` drops the release character
 * (for the innermost split); otherwise release pairs are kept for a later split.
 */
function splitAt(
  text: string,
  by: string,
  release: string | undefined,
  resolve: boolean,
): string[] {
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (release !== undefined && ch === release && i + 1 < text.length) {
      current += resolve ? text[i + 1] : ch + text[i + 1];
      i++;
    } else if (ch === by) {
      out.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

function segment(raw: string, element: string, component: string, release?: string): Segment {
  const [tag = '', ...rest] = splitAt(raw, element, release, false);
  const elements = rest.map((e) => trimEnd(splitAt(e, component, release, true), (c) => c === ''));
  return { tag: tag.trim(), elements: trimEnd(elements, (e) => e.length === 0) };
}

function splitSegments(body: string, terminator: string, release?: string): string[] {
  // Line breaks between segments are layout, not content.
  return splitAt(body, terminator, release, false)
    .map((s) => s.replace(/^[\r\n]+/, ''))
    .filter((s) => s.trim() !== '');
}

/** The editype a file's first bytes declare, or undefined for anything that is not EDI. */
export function sniffEdi(text: string): 'x12' | 'edifact' | undefined {
  const start = text.replace(/^\uFEFF/, '').trimStart();
  if (start.startsWith('ISA')) return 'x12';
  if (start.startsWith('UNA') || start.startsWith('UNB')) return 'edifact';
  return undefined;
}

/** Parses an X12 or EDIFACT file into segments; undefined when it is not well formed. */
export function parseEdi(text: string): EdiFile | undefined {
  const body = text.replace(/^\uFEFF/, '').trimStart();
  const editype = sniffEdi(body);
  if (editype === 'x12') {
    // ISA is fixed width: element separator at 3, component separator at 104, terminator at 105.
    if (body.length < 106) return undefined;
    const element = body[3] as string;
    const component = body[104] as string;
    const terminator = body[105] as string;
    const segments = splitSegments(body, terminator).map((s) => segment(s, element, component));
    return { editype, segments };
  }
  if (editype === 'edifact') {
    let una: string | undefined;
    let rest = body;
    let chars = ":+.? '";
    if (body.startsWith('UNA')) {
      if (body.length < 9) return undefined;
      chars = body.slice(3, 9);
      una = body.slice(0, 9);
      rest = body.slice(9);
    }
    const [component, element, , release, , terminator] = chars.split('') as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const releaseChar = release === ' ' ? undefined : release;
    const segments = splitSegments(rest, terminator, releaseChar).map((s) =>
      segment(s, element, component, releaseChar),
    );
    return { editype, ...(una === undefined ? {} : { una }), segments };
  }
  return undefined;
}

/** Element positions (1-based, as the standards number them) ignored per envelope segment. */
const IGNORED: Record<'x12' | 'edifact', Record<string, number[]>> = {
  // ISA09 date, ISA10 time, ISA13; GS04 date, GS05 time, GS06; ST02, SE02, GE02, IEA02.
  x12: { ISA: [9, 10, 13], GS: [4, 5, 6], ST: [2], SE: [2], GE: [2], IEA: [2] },
  // UNB S004 and 0020; UNG S004 and 0048; UNH 0062; UNT 0062; UNE 0048; UNZ 0020.
  edifact: { UNB: [4, 5], UNG: [4, 5], UNH: [1], UNT: [2], UNE: [2], UNZ: [2] },
};

/** A copy of the segments with the format's ignored envelope values blanked. */
export function withoutEnvelopeValues(file: EdiFile): Segment[] {
  const ignored = IGNORED[file.editype];
  return file.segments.map((s) => {
    const positions = ignored[s.tag];
    if (positions === undefined) return s;
    return {
      tag: s.tag,
      elements: s.elements.map((e, i) => (positions.includes(i + 1) ? [] : e)),
    };
  });
}

/** One interchange: who receives it and its control numbers (format "Outbound checks"). */
export interface Interchange {
  standard: 'x12' | 'edifact';
  receiver: string;
  control: string;
  groups: string[];
  messages: string[];
}

const value = (s: Segment, element: number, component = 1): string =>
  (s.elements[element - 1]?.[component - 1] ?? '').trim();

/** The interchanges of a parsed file with their control numbers. */
export function interchanges(file: EdiFile): Interchange[] {
  const out: Interchange[] = [];
  let current: Interchange | undefined;
  for (const s of file.segments) {
    if (s.tag === 'ISA' || s.tag === 'UNB') {
      current =
        s.tag === 'ISA'
          ? {
              standard: 'x12',
              receiver: `${value(s, 7)}:${value(s, 8)}`,
              control: value(s, 13),
              groups: [],
              messages: [],
            }
          : {
              standard: 'edifact',
              receiver: `${value(s, 3, 2)}:${value(s, 3, 1)}`,
              control: value(s, 5),
              groups: [],
              messages: [],
            };
      out.push(current);
    } else if (current !== undefined) {
      if (s.tag === 'GS') current.groups.push(value(s, 6));
      else if (s.tag === 'UNG') current.groups.push(value(s, 5));
      else if (s.tag === 'ST' || s.tag === 'UNH')
        current.messages.push(value(s, s.tag === 'ST' ? 2 : 1));
    }
  }
  return out;
}
