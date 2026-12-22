// The EDIFACT envelope pass (REQ-GRM-007, REQ-PRT-001): finds interchanges (UNB..UNZ), optional
// functional groups (UNG..UNE) and messages (UNH..UNT) with their byte ranges, checks counts and
// references, and collects the envelope header values partners are resolved from.
import type { GrammarDocument, RecordDef } from '@spur/grammar';
import type {
  ByteRange,
  DocumentBoundary,
  FunctionalGroupInfo,
  InterchangeInfo,
} from '../../codec.ts';
import { createIssue } from '../../issues/index.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import type { IssueLog } from '../issue-log.ts';
import { syntaxCharset } from './input.ts';
import { RecordMapper } from './records.ts';
import type { RawElement, RawSegment } from './scanner.ts';
import type { EdifactSeparators } from './syntax.ts';

/** A party of the UNB (S002, S003) or UNG (S006, S007). */
export interface EdifactParty {
  readonly id: string;
  readonly qualifier?: string;
  /** UNB reverse routing (0008) or routing (0014) address. */
  readonly routing?: string;
}

export interface EdifactGroupEnvelope {
  /** UNG 0048 */
  readonly reference: string;
  /** UNG 0038 */
  readonly messageGroupId?: string;
  readonly sender?: EdifactParty;
  readonly recipient?: EdifactParty;
}

/** Envelope header values of one interchange (REQ-PRT-001, REQ-ENV-002). */
export interface EdifactEnvelope {
  /** S001 0001, for example `UNOC`. */
  readonly syntaxIdentifier: string;
  /** S001 0002, for example `3`. */
  readonly syntaxVersion: string;
  readonly sender: EdifactParty;
  readonly recipient: EdifactParty;
  /** S004 0017 and 0019. */
  readonly date: string;
  readonly time: string;
  /** Interchange control reference (0020). */
  readonly reference: string;
  /** 0026 */
  readonly applicationReference?: string;
  /** 0035 is `1`. */
  readonly testIndicator: boolean;
  /** True when a UNA preceded the UNB. */
  readonly una: boolean;
  readonly separators: EdifactSeparators;
  readonly groups: readonly EdifactGroupEnvelope[];
}

/** An EDIFACT interchange: the codec contract's information plus the envelope header values. */
export interface EdifactInterchangeInfo extends InterchangeInfo {
  readonly edifact: EdifactEnvelope;
}

const simple = (id: string) => ({ id, type: 'AN' as const });
const composite = (id: string, subs: string[]) => ({ id, composite: subs.map(simple) });

/** Field ids of the service segments, from the ISO 9735 service segment directory. */
export const ENVELOPE_RECORDS: Readonly<Record<string, RecordDef>> = {
  UNB: {
    fields: [
      composite('S001', ['0001', '0002', '0080', '0133']),
      composite('S002', ['0004', '0007', '0008', '0042']),
      composite('S003', ['0010', '0007', '0014', '0046']),
      composite('S004', ['0017', '0019']),
      simple('0020'),
      composite('S005', ['0022', '0025']),
      simple('0026'),
      simple('0029'),
      simple('0031'),
      simple('0032'),
      simple('0035'),
    ],
  },
  UNZ: { fields: [simple('0036'), simple('0020')] },
  UNG: {
    fields: [
      simple('0038'),
      composite('S006', ['0040', '0007']),
      composite('S007', ['0044', '0007']),
      composite('S004', ['0017', '0019']),
      simple('0048'),
      simple('0051'),
      composite('S008', ['0052', '0054', '0057']),
      simple('0058'),
    ],
  },
  UNE: { fields: [simple('0060'), simple('0048')] },
};

/** Service segments that are envelope, not message content. */
export const ENVELOPE_TAGS: ReadonlySet<string> = new Set(['UNA', 'UNB', 'UNZ', 'UNG', 'UNE']);

/** Component `c` (0-based) of the first repetition of element `p` (1-based). */
export const component = (seg: RawSegment, p: number, c = 0): string =>
  seg.elements[p - 1]?.[0]?.[c] ?? '';

function party(element: RawElement | undefined): EdifactParty {
  const [id = '', qualifier = '', routing = ''] = element?.[0] ?? [];
  return {
    id,
    ...(qualifier === '' ? {} : { qualifier }),
    ...(routing === '' ? {} : { routing }),
  };
}

type Mutable<T> = {
  -readonly [K in keyof T]: T[K];
};

interface OpenInterchange {
  readonly seg: RawSegment;
  readonly start: number;
  readonly info: Mutable<EdifactInterchangeInfo>;
  readonly groups: FunctionalGroupInfo[];
  readonly groupEnvelopes: EdifactGroupEnvelope[];
  readonly documents: DocumentBoundary[];
  /** False when it opened after `collecting` was turned off. */
  readonly keep: boolean;
  messages: number;
  /** Functional groups seen, kept in `groups` or not. */
  groupCount: number;
  end: number;
}

interface OpenGroup {
  readonly seg: RawSegment;
  readonly header: RecordToken;
  /** Its index in the interchange's `groups`; absent when it was not kept. */
  readonly index: number | undefined;
  messages: number;
}

interface OpenMessage {
  readonly seg: RawSegment;
  readonly boundary: Omit<DocumentBoundary, 'range'> & { range: Mutable<ByteRange> };
  count: number;
}

// SPEC-Q-198
/**
 * Heap bytes one kept entry costs, measured on V8 with its header token, envelope values and
 * list slots: an interchange about 1,170, a group about 780, a message boundary about 125.
 */
export const ENVELOPE_COSTS = Object.freeze({ interchange: 1200, group: 800, message: 128 });

/**
 * Runs over the segments in order; `finish` closes what is still open. What it keeps is charged
 * against `budget` heap bytes (ENVELOPE_COSTS). Once `collecting` is off, because the budget ran
 * out (`full` names the segment) or the tokenizer's record cap was reached, checks go on with
 * counters but no further interchange, group or message boundary is kept, so a hostile file
 * cannot grow these lists past a fixed share of its size (REQ-GRM-005).
 */
export class EnvelopeChecker {
  readonly interchanges: EdifactInterchangeInfo[] = [];
  /** Every message from its UNH, in input order, inside an interchange or not. */
  readonly messages: DocumentBoundary[] = [];
  collecting = true;
  /** The segment whose entry did not fit the budget, once one did not. */
  full: RawSegment | undefined;
  #budget: number;
  readonly #issues: IssueLog;
  readonly #grammar: Pick<GrammarDocument, 'syntax'>;
  readonly #mapper: RecordMapper;
  readonly #charset: string | undefined;
  #una: number | undefined;
  #interchange: OpenInterchange | undefined;
  #group: OpenGroup | undefined;
  #message: OpenMessage | undefined;
  #last: RawSegment | undefined;

  /** `charset` is the id the input was decoded with, when it came from a UNB. */
  constructor(
    grammar: Pick<GrammarDocument, 'syntax'>,
    issues: IssueLog,
    charset?: string,
    budget = Number.POSITIVE_INFINITY,
  ) {
    this.#budget = budget;
    this.#grammar = grammar;
    this.#issues = issues;
    this.#charset = charset;
    this.#mapper = new RecordMapper({ records: ENVELOPE_RECORDS }, undefined, '.');
  }

  push(seg: RawSegment): void {
    this.#last = seg;
    switch (seg.tag) {
      case 'UNA':
        this.#una = seg.offset;
        return;
      case 'UNB':
        this.#unb(seg);
        return;
      case 'UNG':
        this.#ung(seg);
        return;
      case 'UNH':
        this.#unh(seg);
        return;
      case 'UNT':
        this.#unt(seg);
        return;
      case 'UNE':
        this.#une(seg);
        return;
      case 'UNZ':
        this.#unz(seg);
        return;
      default:
        if (this.#message !== undefined) {
          this.#message.count++;
          this.#message.boundary.range.end = seg.end;
        } else {
          this.#problem(`Segment ${seg.tag} is outside a message`, seg);
        }
    }
  }

  finish(): void {
    this.#closeMessage();
    this.#closeGroup();
    this.#closeInterchange();
  }

  #unb(seg: RawSegment): void {
    this.finish();
    const syntaxIdentifier = component(seg, 1, 0);
    const known = syntaxCharset(syntaxIdentifier);
    if (known === undefined) {
      this.#problem(`Syntax identifier of UNB is not a supported UN/EDIFACT character set`, seg);
    } else if (this.#charset !== undefined && known.id !== this.#charset) {
      this.#problem(`Syntax identifier of UNB differs from the one the input was read with`, seg);
    }
    const applicationReference = component(seg, 7);
    const start = this.#una ?? seg.offset;
    const groupEnvelopes: EdifactGroupEnvelope[] = [];
    const groups: FunctionalGroupInfo[] = [];
    const documents: DocumentBoundary[] = [];
    const edifact: EdifactEnvelope = {
      syntaxIdentifier,
      syntaxVersion: component(seg, 1, 1),
      sender: party(seg.elements[1]),
      recipient: party(seg.elements[2]),
      date: component(seg, 4, 0),
      time: component(seg, 4, 1),
      reference: component(seg, 5),
      ...(applicationReference === '' ? {} : { applicationReference }),
      testIndicator: component(seg, 11) === '1',
      una: seg.una === true,
      separators: seg.separators,
      groups: groupEnvelopes,
    };
    this.#interchange = {
      seg,
      start,
      info: {
        range: { start, end: seg.end },
        header: this.#mapper.map(seg),
        groups,
        documents,
        edifact,
      },
      groups,
      groupEnvelopes,
      documents,
      keep: this.#keep(ENVELOPE_COSTS.interchange, seg),
      messages: 0,
      groupCount: 0,
      end: seg.end,
    };
    this.#una = undefined;
  }

  #ung(seg: RawSegment): void {
    this.#closeMessage();
    this.#closeGroup();
    const ic = this.#interchange;
    if (ic === undefined) this.#problem('UNG is outside an interchange', seg);
    if (ic !== undefined) ic.groupCount++;
    const keep = ic !== undefined && this.#keep(ENVELOPE_COSTS.group, seg);
    this.#group = {
      seg,
      header: this.#mapper.map(seg),
      index: keep ? ic.groups.length : undefined,
      messages: 0,
    };
    this.#extend(seg);
    if (!keep) return;
    const sender = party(seg.elements[1]);
    const recipient = party(seg.elements[2]);
    const messageGroupId = component(seg, 1);
    ic.groupEnvelopes.push({
      reference: component(seg, 5),
      ...(messageGroupId === '' ? {} : { messageGroupId }),
      ...(sender.id === '' ? {} : { sender }),
      ...(recipient.id === '' ? {} : { recipient }),
    });
    // The group info is completed when its UNE arrives; a placeholder keeps the index stable.
    ic.groups.push({ range: { start: seg.offset, end: seg.end }, header: this.#group.header });
  }

  #unh(seg: RawSegment): void {
    this.#closeMessage();
    const messageType = component(seg, 2);
    const reference = component(seg, 1);
    const boundary = {
      range: { start: seg.offset, end: seg.end },
      ...(messageType === '' ? {} : { messageType }),
      ...(reference === '' ? {} : { reference }),
      ...(this.#group?.index === undefined || this.#interchange === undefined
        ? {}
        : { group: this.#group.index }),
    };
    this.#message = { seg, boundary, count: 1 };
    if (!this.#keep(ENVELOPE_COSTS.message, seg)) return;
    this.messages.push(boundary);
    this.#interchange?.documents.push(boundary);
  }

  #unt(seg: RawSegment): void {
    const msg = this.#message;
    if (msg === undefined) {
      this.#problem('UNT has no matching UNH', seg);
      return;
    }
    msg.count++;
    msg.boundary.range.end = seg.end;
    this.#count(seg, component(seg, 1), msg.count, 'segments');
    this.#reference(seg, component(seg, 2), component(msg.seg, 1), 'UNH');
    this.#message = undefined;
    if (this.#group !== undefined) this.#group.messages++;
    if (this.#interchange !== undefined) this.#interchange.messages++;
    this.#extend(seg);
  }

  #une(seg: RawSegment): void {
    this.#closeMessage();
    const group = this.#group;
    if (group === undefined) {
      this.#problem('UNE has no matching UNG', seg);
      return;
    }
    this.#count(seg, component(seg, 1), group.messages, 'messages');
    this.#reference(seg, component(seg, 2), component(group.seg, 5), 'UNG');
    this.#completeGroup(group, seg);
    this.#group = undefined;
  }

  #unz(seg: RawSegment): void {
    this.#closeMessage();
    this.#closeGroup();
    const ic = this.#interchange;
    if (ic === undefined) {
      this.#problem('UNZ has no matching UNB', seg);
      return;
    }
    const grouped = ic.groupCount > 0;
    this.#count(
      seg,
      component(seg, 1),
      grouped ? ic.groupCount : ic.messages,
      grouped ? 'groups' : 'messages',
    );
    this.#reference(seg, component(seg, 2), component(ic.seg, 5), 'UNB');
    ic.info.trailer = this.#mapper.map(seg);
    ic.end = seg.end;
    this.#closeInterchange();
  }

  /** Charges `cost` to the budget; false when nothing more is kept. */
  #keep(cost: number, seg: RawSegment): boolean {
    if (!this.collecting) return false;
    if (cost > this.#budget) {
      this.collecting = false;
      this.full = seg;
      return false;
    }
    this.#budget -= cost;
    return true;
  }

  #extend(seg: RawSegment): void {
    if (this.#interchange !== undefined) this.#interchange.end = seg.end;
  }

  #completeGroup(group: OpenGroup, trailer: RawSegment | undefined): void {
    const ic = this.#interchange;
    const end = trailer?.end ?? this.#last?.end ?? group.seg.end;
    if (ic === undefined) return;
    ic.end = Math.max(ic.end, end);
    if (group.index === undefined) return;
    ic.groups[group.index] = {
      range: { start: group.seg.offset, end },
      header: group.header,
      ...(trailer === undefined ? {} : { trailer: this.#mapper.map(trailer) }),
    };
  }

  #closeMessage(): void {
    const msg = this.#message;
    if (msg === undefined) return;
    this.#problem('UNH has no matching UNT', msg.seg);
    this.#extend({ ...msg.seg, end: msg.boundary.range.end });
    this.#message = undefined;
  }

  #closeGroup(): void {
    const group = this.#group;
    if (group === undefined) return;
    this.#problem('UNG has no matching UNE', group.seg);
    this.#completeGroup(group, undefined);
    this.#group = undefined;
  }

  #closeInterchange(): void {
    const ic = this.#interchange;
    if (ic === undefined) return;
    if (ic.info.trailer === undefined) this.#problem('UNB has no matching UNZ', ic.seg);
    ic.info.range = { start: ic.start, end: ic.end };
    if (ic.keep) this.interchanges.push(ic.info);
    this.#interchange = undefined;
  }

  #count(seg: RawSegment, text: string, actual: number, counted: string): void {
    if (/^\d{1,15}$/.test(text) && Number(text) === actual) return;
    this.#issues.push(
      createIssue('envelope.countMismatch', { recordId: seg.tag, counted }, this.#location(seg), {
        grammar: this.#grammar,
      }),
    );
  }

  #reference(seg: RawSegment, text: string, expected: string, header: string): void {
    if (text === expected) return;
    this.#issues.push(
      createIssue(
        'envelope.referenceMismatch',
        { recordId: seg.tag, header },
        this.#location(seg),
        { grammar: this.#grammar },
      ),
    );
  }

  #location(seg: RawSegment) {
    return { nodePath: `${seg.tag}[1]`, segment: seg.number, offset: seg.offset };
  }

  #problem(message: string, seg: RawSegment): void {
    this.#issues.push({
      code: 'ENVELOPE_INVALID',
      severity: 'error',
      message,
      recordId: seg.tag,
      segment: seg.number,
      offset: seg.offset,
    });
  }
}
