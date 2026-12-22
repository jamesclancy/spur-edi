// UN/EDIFACT interchanges for the personas, written in this repo from the public UNECE syntax
// rules (ISO 9735) and the D96A ORDERS and INVOIC message directories (clean room, section 1).
// This is a partner's view: build, check the envelope shape, and sniff the envelope. It is not a
// codec; the engine's codec lives in packages/edi-core.

export interface EdifactSeparators {
  component: string;
  element: string;
  decimal: string;
  release: string;
  segment: string;
}

/** ISO 9735 default service characters, as `UNA:+.? '` declares them. */
export const DEFAULT_SEPARATORS: EdifactSeparators = {
  component: ':',
  element: '+',
  decimal: '.',
  release: '?',
  segment: "'",
};

/** An element is a value or a list of components. */
export type EdifactElement = string | readonly string[];
export type EdifactSegment = readonly [tag: string, ...elements: EdifactElement[]];

export interface EdifactMessage {
  /** UNH 0062, the message reference. */
  ref: string;
  /** UNH S009, for example `['ORDERS', 'D', '96A', 'UN']`. */
  type: readonly string[];
  /** The body: everything between UNH and UNT. */
  body: readonly EdifactSegment[];
}

export interface EdifactInterchange {
  separators?: EdifactSeparators;
  /** Write a UNA segment. Default true; forced on for non-default separators. */
  una?: boolean;
  syntax?: readonly string[];
  sender: readonly string[];
  recipient: readonly string[];
  /** UNB S004 date (YYMMDD) and time (HHMM). */
  prepared: readonly [string, string];
  /** UNB 0020, the interchange control reference. */
  ref: string;
  messages: readonly EdifactMessage[];
}

const sameSeparators = (a: EdifactSeparators, b: EdifactSeparators): boolean =>
  a.component === b.component &&
  a.element === b.element &&
  a.decimal === b.decimal &&
  a.release === b.release &&
  a.segment === b.segment;

function escapeValue(value: string, s: EdifactSeparators): string {
  let out = '';
  for (const ch of value) {
    if (ch === s.component || ch === s.element || ch === s.release || ch === s.segment) {
      out += s.release;
    }
    out += ch;
  }
  return out;
}

function writeSegment(segment: EdifactSegment, s: EdifactSeparators): string {
  const [tag, ...elements] = segment;
  const parts = elements.map((e) =>
    typeof e === 'string' ? escapeValue(e, s) : e.map((c) => escapeValue(c, s)).join(s.component),
  );
  return [tag, ...parts].join(s.element) + s.segment;
}

/** Serialises an interchange; UNT and UNZ counts are computed. */
export function buildEdifact(ic: EdifactInterchange): string {
  const s = ic.separators ?? DEFAULT_SEPARATORS;
  const una = ic.una !== false || !sameSeparators(s, DEFAULT_SEPARATORS);
  const segments: EdifactSegment[] = [
    ['UNB', ic.syntax ?? ['UNOC', '3'], ic.sender, ic.recipient, ic.prepared, ic.ref],
  ];
  for (const message of ic.messages) {
    segments.push(['UNH', message.ref, message.type], ...message.body);
    segments.push(['UNT', String(message.body.length + 2), message.ref]);
  }
  segments.push(['UNZ', String(ic.messages.length), ic.ref]);
  const head = una ? `UNA${s.component}${s.element}${s.decimal}${s.release} ${s.segment}` : '';
  return head + segments.map((segment) => writeSegment(segment, s)).join('');
}

/** A parsed segment: tag, then elements as component lists (release characters removed). */
export interface ParsedSegment {
  tag: string;
  elements: string[][];
}

export interface ParsedEdifact {
  separators: EdifactSeparators;
  hasUna: boolean;
  segments: ParsedSegment[];
}

/** Splits text on a separator, honouring the release character. */
function split(text: string, separator: string, release: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === release && i + 1 < text.length) {
      current += ch + text.charAt(i + 1);
      i += 1;
    } else if (ch === separator) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

function unescapeValue(text: string, release: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === release && i + 1 < text.length) {
      out += text.charAt(i + 1);
      i += 1;
    } else out += ch;
  }
  return out;
}

/** Parses the service string advice and segments; undefined when the text is not EDIFACT. */
export function parseEdifact(text: string): ParsedEdifact | undefined {
  let body = text.replace(/^\uFEFF/, '');
  let separators = DEFAULT_SEPARATORS;
  const hasUna = body.startsWith('UNA');
  if (hasUna) {
    if (body.length < 9) return;
    separators = {
      component: body.charAt(3),
      element: body.charAt(4),
      decimal: body.charAt(5),
      release: body.charAt(6),
      segment: body.charAt(8),
    };
    body = body.slice(9);
  }
  body = body.trimStart();
  if (!body.startsWith('UNB')) return;
  const segments = split(body, separators.segment, separators.release)
    .map((raw) => raw.replace(/^[\r\n]+/, ''))
    .filter((raw) => raw.length > 0)
    .map((raw) => {
      const [tag = '', ...elements] = split(raw, separators.element, separators.release);
      return {
        tag,
        elements: elements.map((e) =>
          split(e, separators.component, separators.release).map((c) =>
            unescapeValue(c, separators.release),
          ),
        ),
      };
    });
  return { separators, hasUna, segments };
}

const value = (segment: ParsedSegment | undefined, element: number, component = 0): string =>
  segment?.elements[element]?.[component] ?? '';

/**
 * Envelope shape problems (AC6): UNB first and UNZ last, matching references, a UNH/UNT pair per
 * message with the right segment count, and the UNZ message count. Symptoms only, no content.
 */
export function edifactShapeProblems(text: string): string[] {
  const parsed = parseEdifact(text);
  if (parsed === undefined) return ['not an EDIFACT interchange'];
  const { segments } = parsed;
  const problems: string[] = [];
  const unb = segments[0];
  const unz = segments[segments.length - 1];
  if (unz?.tag !== 'UNZ' || segments.length < 2) return ['missing UNZ trailer'];
  if (value(unz, 1) !== value(unb, 4)) problems.push('UNZ reference differs from UNB');
  let messages = 0;
  let open: { ref: string; start: number } | undefined;
  for (let i = 1; i < segments.length - 1; i += 1) {
    const segment = segments[i] as ParsedSegment;
    if (segment.tag === 'UNH') {
      if (open) problems.push('UNH inside an open message');
      open = { ref: value(segment, 0), start: i };
      messages += 1;
    } else if (segment.tag === 'UNT') {
      if (!open) {
        problems.push('UNT without UNH');
        continue;
      }
      if (value(segment, 0) !== String(i - open.start + 1)) {
        problems.push('UNT segment count is wrong');
      }
      if (value(segment, 1) !== open.ref) problems.push('UNT reference differs from UNH');
      open = undefined;
    } else if (!open) problems.push('segment outside a message');
  }
  if (open) problems.push('message without UNT');
  if (value(unz, 0) !== String(messages)) problems.push('UNZ message count is wrong');
  if (messages === 0) problems.push('no messages');
  return problems;
}

/** What a partner reads from an envelope without parsing the business content. */
export interface EdifactEnvelope {
  syntax: 'edifact';
  ref: string;
  sender: string;
  recipient: string;
  messageTypes: string[];
  /** CONTRL UCI segments: the reference acknowledged and the action code (0083). */
  acknowledgements: { ref: string; action: string }[];
}

/** Envelope sniff: UNB parties and reference, UNH message types, CONTRL UCI (AC2). */
export function sniffEdifact(text: string): EdifactEnvelope | undefined {
  const parsed = parseEdifact(text);
  const unb = parsed?.segments[0];
  if (parsed === undefined || unb?.tag !== 'UNB') return;
  return {
    syntax: 'edifact',
    ref: value(unb, 4),
    sender: value(unb, 1),
    recipient: value(unb, 2),
    messageTypes: parsed.segments.filter((s) => s.tag === 'UNH').map((s) => value(s, 1)),
    acknowledgements: parsed.segments
      .filter((s) => s.tag === 'UCI')
      .map((s) => ({ ref: value(s, 0), action: value(s, 3) })),
  };
}

/** CONTRL action codes (UN/EDIFACT data element 0083). */
export const CONTRL_ACCEPTED = '7';
export const CONTRL_REJECTED = '4';

/** A CONTRL D3 interchange acknowledging one received interchange. */
export function buildContrl(input: {
  from: readonly string[];
  to: readonly string[];
  prepared: readonly [string, string];
  ref: string;
  acknowledged: { ref: string; sender: readonly string[]; recipient: readonly string[] };
  action: typeof CONTRL_ACCEPTED | typeof CONTRL_REJECTED;
  separators?: EdifactSeparators;
}): string {
  const uci: EdifactSegment = [
    'UCI',
    input.acknowledged.ref,
    input.acknowledged.sender,
    input.acknowledged.recipient,
    input.action,
    // 0085 syntax error code 12 "invalid value" on a rejection.
    ...(input.action === CONTRL_REJECTED ? ['12'] : []),
  ];
  return buildEdifact({
    ...(input.separators ? { separators: input.separators } : {}),
    sender: input.from,
    recipient: input.to,
    prepared: input.prepared,
    ref: input.ref,
    messages: [{ ref: '1', type: ['CONTRL', 'D', '3', 'UN'], body: [uci] }],
  });
}
