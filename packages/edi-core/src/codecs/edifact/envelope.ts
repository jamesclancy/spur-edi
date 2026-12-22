// The EDIFACT envelope pass (REQ-GRM-007, REQ-PRT-001): finds interchanges (UNB..UNZ), optional
// functional groups (UNG..UNE) and messages (UNH..UNT) with their byte ranges, checks counts and
// references, and collects the envelope header values partners are resolved from.
import type { GrammarDocument, RecordDef } from '@spur/grammar';
import type { Charset } from '../../charset/index.ts';
import type { DocumentBoundary, InterchangeInfo } from '../../codec.ts';
import { createIssue } from '../../issues/index.ts';
import type { IssueLog } from '../issue-log.ts';
import {
  component,
  defineLazy,
  EnvelopeStore,
  GROUP,
  IC,
  lazyList,
  MESSAGE,
  SEPARATORS_COST,
} from './envelope-store.ts';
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

export { component };

function party(element: RawElement | undefined): EdifactParty {
  const [id = '', qualifier = '', routing = ''] = element?.[0] ?? [];
  return {
    id,
    ...(qualifier === '' ? {} : { qualifier }),
    ...(routing === '' ? {} : { routing }),
  };
}

function groupEnvelope(seg: RawSegment): EdifactGroupEnvelope {
  const sender = party(seg.elements[1]);
  const recipient = party(seg.elements[2]);
  const messageGroupId = component(seg, 1);
  return {
    reference: component(seg, 5),
    ...(messageGroupId === '' ? {} : { messageGroupId }),
    ...(sender.id === '' ? {} : { sender }),
    ...(recipient.id === '' ? {} : { recipient }),
  };
}

interface OpenInterchange {
  readonly seg: RawSegment;
  /** Its row in the store; absent when it opened after `collecting` was turned off. */
  readonly row: number | undefined;
  messages: number;
  /** Functional groups seen, kept or not. */
  groupCount: number;
  /** Functional groups kept. */
  kept: number;
  end: number;
  closed: boolean;
}

interface OpenGroup {
  readonly seg: RawSegment;
  /** Its row in the store and its index in the interchange's `groups`, when it was kept. */
  readonly row: number | undefined;
  readonly index: number | undefined;
  messages: number;
}

interface OpenMessage {
  readonly seg: RawSegment;
  /** Its row in the store, when it was kept. */
  readonly row: number | undefined;
  count: number;
  end: number;
}

// SPEC-Q-198 (decided 2026-12-21: keep the budget as a backstop, with lighter details; WP-117)
/**
 * Bytes one kept entry costs in the envelope store (WP-117): its row of 4-byte cells (an
 * interchange 64, a group 36, a message 24) plus a margin for the partly filled last chunk,
 * rounded up. Measured on V8 (Node 24) in a child process with `--expose-gc`: tokenize n and 2n
 * entries of one kind, hold only the interchange and message lists, collect garbage, and divide
 * the growth of `arrayBuffers` by n. An interchange with its message measured 86 bytes, a group
 * 35, a bare message 24; the heap kept beside the store does not grow with the entry count. The
 * test `measured store costs stay within ENVELOPE_COSTS` in test/edifact-peak.test.ts repeats the
 * measurement. A separators set the store has not seen yet costs SEPARATORS_COST more.
 */
export const ENVELOPE_COSTS = Object.freeze({
  interchange: IC.width * 4 + 8,
  group: GROUP.width * 4 + 4,
  message: MESSAGE.width * 4 + 8,
});

/**
 * Runs over the segments in order; `finish` closes what is still open. What it keeps goes into a
 * compact store (WP-117) and is charged against `budget` heap bytes (ENVELOPE_COSTS). Once
 * `collecting` is off, because the budget ran out (`full` names the segment) or the tokenizer's
 * record cap was reached, checks go on with counters but no further interchange, group or message
 * boundary is kept, so a file that is almost all envelope cannot grow the store past a fixed share
 * of its size (REQ-GRM-005).
 */
export class EnvelopeChecker {
  collecting = true;
  /** The segment whose entry did not fit the budget, once one did not. */
  full: RawSegment | undefined;
  #budget: number;
  readonly #issues: IssueLog;
  readonly #grammar: Pick<GrammarDocument, 'syntax'>;
  readonly #store: EnvelopeStore;
  readonly #charset: string | undefined;
  #una: number | undefined;
  #interchange: OpenInterchange | undefined;
  #group: OpenGroup | undefined;
  #message: OpenMessage | undefined;
  #last: RawSegment | undefined;

  /**
   * `input` is retained to read entries again and must stay unchanged while they are read;
   * `decodedWith` is the charset it was decoded with, and `charset` its id when it came from a UNB.
   */
  constructor(
    grammar: Pick<GrammarDocument, 'syntax'>,
    issues: IssueLog,
    input: Uint8Array,
    decodedWith: Charset,
    charset?: string,
    budget = Number.POSITIVE_INFINITY,
  ) {
    this.#budget = budget;
    this.#grammar = grammar;
    this.#issues = issues;
    this.#charset = charset;
    const mapper = new RecordMapper({ records: ENVELOPE_RECORDS }, undefined, '.');
    this.#store = new EnvelopeStore(input, decodedWith, mapper);
  }

  /** Every interchange kept, each entry built when read. */
  get interchanges(): readonly EdifactInterchangeInfo[] {
    return lazyList(this.#store.interchanges.length, (row) => this.#interchangeInfo(row));
  }

  /** Every message kept from its UNH, in input order, inside an interchange or not. */
  get messages(): readonly DocumentBoundary[] {
    return lazyList(this.#store.messages.length, (row) => this.#store.message(row));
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
          this.#messageEnd(this.#message, seg.end);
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
    const start = this.#una ?? seg.offset;
    this.#una = undefined;
    let row: number | undefined;
    if (this.#keep(ENVELOPE_COSTS.interchange, seg, seg.readWith, seg.separators)) {
      const store = this.#store;
      const t = store.interchanges;
      row = t.add();
      store.putSegment(t, row, IC.unb, seg);
      t.set(row, IC.start, start);
      t.set(row, IC.end, seg.end);
      t.set(row, IC.separators, store.separatorsId(seg.separators));
      t.set(row, IC.firstGroup, store.groups.length);
      t.set(row, IC.groups, 0);
      t.set(row, IC.firstMessage, store.messages.length);
      t.set(row, IC.messages, 0);
      t.set(row, IC.una, seg.una === true ? 1 : 0);
    }
    this.#interchange = {
      seg,
      row,
      messages: 0,
      groupCount: 0,
      kept: 0,
      end: seg.end,
      closed: false,
    };
  }

  #ung(seg: RawSegment): void {
    this.#closeMessage();
    this.#closeGroup();
    const ic = this.#interchange;
    if (ic === undefined) this.#problem('UNG is outside an interchange', seg);
    if (ic !== undefined) ic.groupCount++;
    let row: number | undefined;
    let index: number | undefined;
    if (ic?.row !== undefined && this.#keep(ENVELOPE_COSTS.group, seg, seg.separators)) {
      const store = this.#store;
      row = store.groups.add();
      store.putSegment(store.groups, row, GROUP.ung, seg);
      store.groups.set(row, GROUP.end, seg.end);
      index = ic.kept++;
      store.interchanges.set(ic.row, IC.groups, ic.kept);
    }
    this.#group = { seg, row, index, messages: 0 };
    this.#extend(seg);
  }

  #unh(seg: RawSegment): void {
    this.#closeMessage();
    let row: number | undefined;
    if (this.#keep(ENVELOPE_COSTS.message, seg, seg.separators)) {
      const store = this.#store;
      const t = store.messages;
      row = t.add();
      store.putSegment(t, row, MESSAGE.unh, seg);
      t.set(row, MESSAGE.end, seg.end);
      const ic = this.#interchange;
      const index = this.#group?.index;
      if (index !== undefined && ic !== undefined) t.set(row, MESSAGE.group, index);
      if (ic?.row !== undefined) {
        const ics = store.interchanges;
        ics.set(ic.row, IC.messages, t.length - ics.get(ic.row, IC.firstMessage));
      }
    }
    this.#message = { seg, row, count: 1, end: seg.end };
  }

  #unt(seg: RawSegment): void {
    const msg = this.#message;
    if (msg === undefined) {
      this.#problem('UNT has no matching UNH', seg);
      return;
    }
    msg.count++;
    this.#messageEnd(msg, seg.end);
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
    ic.closed = true;
    // The UNZ is read with the separators in effect since the UNB, already in the store.
    if (ic.row !== undefined) this.#store.putSegment(this.#store.interchanges, ic.row, IC.unz, seg);
    ic.end = seg.end;
    this.#closeInterchange();
  }

  /**
   * Charges `cost`, plus SEPARATORS_COST for each separators set the store has not seen, to the
   * budget; false when nothing more is kept.
   */
  #keep(cost: number, seg: RawSegment, ...separators: (EdifactSeparators | undefined)[]): boolean {
    if (!this.collecting) return false;
    const fresh = separators.filter(
      (s, i) => s !== undefined && separators.indexOf(s) === i && this.#store.isNew(s),
    ).length;
    const total = cost + fresh * SEPARATORS_COST;
    if (total > this.#budget) {
      this.collecting = false;
      this.full = seg;
      return false;
    }
    this.#budget -= total;
    return true;
  }

  #messageEnd(msg: OpenMessage, end: number): void {
    msg.end = end;
    if (msg.row !== undefined) this.#store.messages.set(msg.row, MESSAGE.end, end);
  }

  #extend(seg: RawSegment): void {
    if (this.#interchange !== undefined) this.#interchange.end = seg.end;
  }

  #completeGroup(group: OpenGroup, trailer: RawSegment | undefined): void {
    const ic = this.#interchange;
    const end = trailer?.end ?? this.#last?.end ?? group.seg.end;
    if (ic === undefined) return;
    ic.end = Math.max(ic.end, end);
    if (group.row === undefined) return;
    const store = this.#store;
    store.groups.set(group.row, GROUP.end, end);
    if (trailer !== undefined) store.putSegment(store.groups, group.row, GROUP.une, trailer);
  }

  #closeMessage(): void {
    const msg = this.#message;
    if (msg === undefined) return;
    this.#problem('UNH has no matching UNT', msg.seg);
    this.#extend({ ...msg.seg, end: msg.end });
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
    if (!ic.closed) this.#problem('UNB has no matching UNZ', ic.seg);
    if (ic.row !== undefined) this.#store.interchanges.set(ic.row, IC.end, ic.end);
    this.#interchange = undefined;
  }

  /** The info of interchange row `row`; header, trailer and envelope values read on first use. */
  #interchangeInfo(row: number): EdifactInterchangeInfo {
    const store = this.#store;
    const t = store.interchanges;
    const after = t.get(row, IC.separators);
    const firstGroup = t.get(row, IC.firstGroup);
    const groups = t.get(row, IC.groups);
    const firstMessage = t.get(row, IC.firstMessage);
    const info: Record<string, unknown> = {
      range: { start: t.get(row, IC.start), end: t.get(row, IC.end) },
    };
    defineLazy(info, 'header', () => store.token(t, row, IC.unb, after));
    info.groups = lazyList(groups, (i) => store.group(firstGroup + i));
    info.documents = lazyList(t.get(row, IC.messages), (i) => store.message(firstMessage + i));
    defineLazy(info, 'edifact', (): EdifactEnvelope => {
      const seg = store.segment(t, row, IC.unb, after);
      const applicationReference = component(seg, 7);
      return {
        syntaxIdentifier: component(seg, 1, 0),
        syntaxVersion: component(seg, 1, 1),
        sender: party(seg.elements[1]),
        recipient: party(seg.elements[2]),
        date: component(seg, 4, 0),
        time: component(seg, 4, 1),
        reference: component(seg, 5),
        ...(applicationReference === '' ? {} : { applicationReference }),
        testIndicator: component(seg, 11) === '1',
        una: t.get(row, IC.una) === 1,
        separators: seg.separators,
        groups: lazyList(groups, (i) =>
          groupEnvelope(store.segment(store.groups, firstGroup + i, GROUP.ung)),
        ),
      };
    });
    if (store.hasSegment(t, row, IC.unz)) {
      defineLazy(info, 'trailer', () => store.token(t, row, IC.unz));
    }
    return info as unknown as EdifactInterchangeInfo;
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

// SPEC-Q-198 (decided 2026-12-21: keep the budget as a backstop, with lighter details; WP-117)
/**
 * Bytes the envelope store may keep for an input of `bytes`: as much again as the input, and at
 * least 1 MiB, so with the decoded text peak memory stays under four times the input
 * (REQ-GRM-005). With the compact store (WP-117) only input that is almost all envelope, such as
 * empty interchanges, reaches it.
 */
export function envelopeBudget(bytes: number): number {
  return Math.max(EDIFACT_ENVELOPE_FLOOR, bytes);
}

const EDIFACT_ENVELOPE_FLOOR = 1_048_576;
