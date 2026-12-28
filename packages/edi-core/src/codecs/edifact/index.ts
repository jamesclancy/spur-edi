// The UN/EDIFACT codec (WP-108) behind `EditypeCodec` (REQ-GRM-014): UNA detection, release
// character, UNB/UNZ and optional UNG/UNE envelopes, UNH..UNT documents with byte ranges, count
// and reference checks (REQ-GRM-007), and a writer that fills counts and escapes separators
// (REQ-GRM-010). Built from the UNECE UN/EDIFACT syntax rules (ISO 9735) only.
import { type ErrorCode, edifactEnvelopeSettingsSchema, SpurError } from '@spur/domain';
import type { EffectiveGrammar } from '@spur/grammar';
import { z } from 'zod';
import { resolveCharset } from '../../charset/index.ts';
import type {
  CodecGrammar,
  DocumentBoundary,
  EditypeCodec,
  TokenizeResult,
  WriteResult,
} from '../../codec.ts';
import type { Issue } from '../../issues/index.ts';
import {
  type RecordToken,
  type SourcePositions,
  TreeBuilder,
} from '../../structure/tree-builder.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import {
  type EdifactInterchangeInfo,
  type EdifactParty,
  ENVELOPE_RECORDS,
  ENVELOPE_TAGS,
  EnvelopeChecker,
  envelopeBudget,
} from './envelope.ts';
import { decodeInput, syntaxCharset } from './input.ts';
import { RecordMapper } from './records.ts';
import { scanEdifactEnvelope } from './scan.ts';
import { type RawSegment, scanSegments } from './scanner.ts';
import {
  defaultSeparators,
  EDIFACT_DEFAULT_SEPARATORS,
  EDIFACT_LIMITS,
  formatUna,
  grammarMark,
  grammarSeparators,
  parseUna,
  sameSeparators,
  used,
  withOptional,
} from './syntax.ts';
import { type Elements, MessageWriter, SegmentWriter } from './writer.ts';

/** Most issues one EDIFACT tokenize keeps before the summary: the shared codec cap. */
export { MAX_CODEC_ISSUES as MAX_EDIFACT_ISSUES } from '../issue-log.ts';
export type {
  EdifactEnvelope,
  EdifactGroupEnvelope,
  EdifactInterchangeInfo,
  EdifactParty,
} from './envelope.ts';
export { scanEdifactEnvelope } from './scan.ts';
export {
  EDIFACT_DEFAULT_SEPARATORS,
  EDIFACT_LIMITS,
  type EdifactDecimalMark,
  type EdifactSeparators,
} from './syntax.ts';

/**
 * What the EDIFACT tokenizer returns: the contract's result plus every message boundary.
 *
 * Envelope lists (WP-117): `interchanges`, `messages` and the `groups`, `documents` and
 * `edifact.groups` lists inside them are read-only views over a compact store, not plain arrays.
 * - They keep the input `Uint8Array` alive and read it again when an entry is read. The input
 *   must not be changed or reused (a pooled `Buffer`, a reused read buffer) while they are still
 *   read; if it is, values come back wrong without an error.
 * - Each index read builds the entry again (`list[0] !== list[0]`): keep an entry in a variable
 *   to read it more than once.
 * - They index, iterate, spread, map, serialize to JSON and compare with deep equality like
 *   arrays, but `structuredClone`, `postMessage` and `v8.serialize` throw `DataCloneError` on
 *   them. To copy, store or send them, take `snapshotEdifactEnvelope(list)` first: plain arrays
 *   and objects, with no tie to the input.
 */
export interface EdifactTokenizeResult extends TokenizeResult {
  readonly interchanges?: readonly EdifactInterchangeInfo[];
  /** Every message from its UNH in input order, whether or not it sits in an interchange. */
  readonly messages: readonly DocumentBoundary[];
}

/**
 * Tokenizes EDIFACT bytes. Input starting with UNA or UNB is an interchange: the separators come
 * from the UNA or the syntax defaults and the charset from the UNB syntax identifier. Anything
 * else is a bare message (one `document` artifact's byte range), read with the grammar's
 * separators and charset. Records are the message segments (UNH..UNT), produced lazily; the
 * envelope pass runs first, so `interchanges` and envelope issues are ready on return.
 * `interchanges` and `messages` are envelope lists: see `EdifactTokenizeResult` for their
 * lifetime and how to copy them (the input must stay unchanged; `snapshotEdifactEnvelope`).
 */
export function tokenizeEdifact(
  input: Uint8Array,
  grammar: CodecGrammar,
  limits: EdifactCodecOptions = {},
): EdifactTokenizeResult {
  const log = new IssueLog();
  const decoded = decodeInput(input, grammar, log.issues);
  const initial = decoded.interchange ? EDIFACT_DEFAULT_SEPARATORS : grammarSeparators(grammar);
  const checker = new EnvelopeChecker(
    grammar.grammar,
    log,
    input,
    decoded.charset,
    decoded.syntaxId,
    envelopeBudget(input.length),
  );
  const max = EDIFACT_LIMITS.maxRecords(grammar, limits.maxNodes);
  let count = 0;
  // Records and the interchange and group headers count against the record cap, and what the
  // envelope checker keeps against its budget. Past either, the envelope checks go on but nothing
  // more is collected and no further record is read.
  let stop = Number.POSITIVE_INFINITY;
  const halt = (seg: RawSegment, message: string, code: ErrorCode = 'PARSE_SYNTAX'): void => {
    stop = seg.number;
    checker.collecting = false;
    log.keep({
      code,
      severity: 'error',
      message,
      segment: seg.number,
      offset: seg.offset,
    });
  };
  for (const seg of scanSegments(decoded, initial, log, true)) {
    const counted = !ENVELOPE_TAGS.has(seg.tag) || seg.tag === 'UNB' || seg.tag === 'UNG';
    if (counted && ++count === max + 1 && stop === Number.POSITIVE_INFINITY) {
      // The node bound is a structure limit, as in every streaming codec (REQ-GRM-004, Q-183).
      halt(
        seg,
        `Segment ${seg.number}, byte ${seg.offset}: the input has more than ${max} records; the rest is not read`,
        'PARSE_STRUCTURE',
      );
    }
    checker.push(seg);
    if (checker.full === seg && stop === Number.POSITIVE_INFINITY) {
      halt(
        seg,
        'The input has more interchanges, groups and messages than its size allows; the rest is not read',
      );
    }
  }
  checker.finish();
  const mapper = new RecordMapper(grammar.grammar, log, grammarMark(grammar));
  function* records(): Generator<RecordToken> {
    // Syntax issues were reported by the envelope pass.
    for (const seg of scanSegments(decoded, initial)) {
      if (seg.number >= stop) return;
      if (!ENVELOPE_TAGS.has(seg.tag)) yield mapper.map(seg);
    }
  }
  return {
    records: records(),
    issues: log.issues,
    messages: checker.messages,
    ...(decoded.interchange ? { interchanges: checker.interchanges } : {}),
  };
}

/** One message of an interchange, with its tree built by the shared structure engine. */
export interface EdifactParsedDocument {
  readonly tree: Node;
  /** Structure issues of this message (`PARSE_STRUCTURE`). */
  readonly issues: Issue[];
  readonly positions: SourcePositions;
  /** The message's byte range, type and reference; absent for records before any UNH. */
  readonly boundary?: DocumentBoundary;
}

/**
 * Message trees and interchanges of an interchange. `interchanges` and each document's `boundary`
 * come from envelope lists: see `EdifactTokenizeResult` (the input must stay unchanged while they
 * are read; copy with `snapshotEdifactEnvelope` before `structuredClone`).
 */
export interface EdifactParseResult {
  readonly interchanges: readonly EdifactInterchangeInfo[];
  readonly documents: readonly EdifactParsedDocument[];
  /** Tokenizer and envelope issues: `PARSE_SYNTAX`, `PARSE_STRUCTURE`, `ENVELOPE_INVALID`. */
  readonly issues: Issue[];
}

/**
 * An interchange whose message trees are built one at a time, as they are read. `interchanges`
 * is an envelope list: see `EdifactTokenizeResult` (the input must stay unchanged while it and
 * `documents` are read). To copy, snapshot `stream.interchanges` with `snapshotEdifactEnvelope`:
 * `documents` is a generator and stays the live one in a snapshot.
 */
export interface EdifactParseStream {
  readonly interchanges: readonly EdifactInterchangeInfo[];
  /** One document per message, built lazily; reading it completes `issues`. */
  readonly documents: Generator<EdifactParsedDocument>;
  /** Tokenizer and envelope issues: `PARSE_SYNTAX`, `PARSE_STRUCTURE`, `ENVELOPE_INVALID`. */
  readonly issues: Issue[];
}

/**
 * Parses an interchange into one tree per message (section 8 parse stage), yielding each document
 * as soon as its tree is built, so only one message tree is held at a time. The envelope pass
 * runs first: `interchanges` and envelope issues are ready on return. The stream keeps `input`
 * and reads it again: see `EdifactTokenizeResult` for the envelope lists' lifetime and copying.
 */
export function streamEdifactInterchange(
  input: Uint8Array,
  grammar: EffectiveGrammar,
): EdifactParseStream {
  const tokens = tokenizeEdifact(input, grammar);
  const start = grammar.grammar.envelope?.documentStart ?? 'UNH';
  function* documents(): Generator<EdifactParsedDocument> {
    let builder: TreeBuilder | undefined;
    let boundary: DocumentBoundary | undefined;
    let started = 0;
    const done = (b: TreeBuilder): EdifactParsedDocument => {
      const built = b.finish();
      return {
        tree: built.tree,
        issues: built.issues,
        positions: built.positions,
        ...(boundary === undefined ? {} : { boundary }),
      };
    };
    for (const record of tokens.records) {
      if (record.id === start || builder === undefined) {
        if (builder !== undefined) yield done(builder);
        builder = new TreeBuilder(grammar);
        boundary = record.id === start ? tokens.messages[started++] : undefined;
      }
      builder.push(record);
    }
    if (builder !== undefined) yield done(builder);
  }
  return {
    interchanges: tokens.interchanges ?? [],
    documents: documents(),
    issues: tokens.issues,
  };
}

/**
 * Parses an interchange into an array of message trees; see `streamEdifactInterchange`. The
 * result's `interchanges` keeps `input` and reads it again: see `EdifactTokenizeResult`.
 */
export function parseEdifactInterchange(
  input: Uint8Array,
  grammar: EffectiveGrammar,
): EdifactParseResult {
  const stream = streamEdifactInterchange(input, grammar);
  const documents = [...stream.documents];
  return { interchanges: stream.interchanges, documents, issues: stream.issues };
}

/**
 * A plain copy of envelope data (WP-117): `interchanges`, `messages`, an entry, or a value that
 * holds them, such as an `EdifactParseResult`. It copies arrays, the envelope lists and plain
 * objects (prototype `Object.prototype` or `null`), lazily read values included, into plain arrays
 * and objects that can be structured-cloned, posted to a worker or kept after the input is changed
 * or released. Anything else is returned as it is, not copied: generators such as a tokenize
 * result's `records` or a stream's `documents`, typed arrays, maps, sets and class instances keep
 * their identity and type, so a generator in the copy is still the original, live one. Equal to
 * its source under deep equality and JSON.
 */
export function snapshotEdifactEnvelope<T>(value: T): T {
  return plain(value) as T;
}

function plain(value: unknown): unknown {
  if (Array.isArray(value)) return Array.from(value, plain);
  if (value === null || typeof value !== 'object') return value;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) out[key] = plain((value as Record<string, unknown>)[key]);
  return out;
}

/** A resolved EDIFACT envelope profile (REQ-ENV-002). */
export type EdifactEnvelopeSettings = z.infer<typeof edifactEnvelopeSettingsSchema>;

const reference = z.string().min(1).max(14);

const headerSchema = z.strictObject({
  settings: edifactEnvelopeSettingsSchema,
  /** Interchange serial reference (UNB/UNZ 0020), allocated by WP-306. */
  reference,
  /** S004 0017: YYMMDD, or CCYYMMDD for syntax version 4, from the Clock port. */
  date: z.string().regex(/^(?:\d{2})?\d{6}$/),
  /** S004 0019: HHMM. */
  time: z.string().regex(/^\d{4}$/),
  /**
   * Repetition separator; overrides `settings.repetitionSeparator`, which overrides the default:
   * `*` for syntax version 4 and none before (Q-172). Unlike the setting it is accepted at any
   * syntax version, so a passthrough writes a UNA position 5 character back (REQ-GRM-006).
   */
  repetition: z.string().length(1).optional(),
  /** UNG/UNE 0048 per group, in order; defaults to 1, 2, ... */
  groupReferences: z.array(reference).optional(),
  // SPEC-Q-199
  /**
   * Resolved passwords, kept outside `settings` because they are never stored (REQ-DB-006).
   * The envelope stage resolves the settings' `...Ref` SecretStore references into them.
   */
  passwords: z
    .strictObject({
      /** UNB S005 0022 recipient reference/password */
      recipient: z.string().min(1).max(14).optional(),
      /** UNG 0058 application password */
      application: z.string().min(1).max(14).optional(),
    })
    .optional(),
});

/** Envelope header values for writing an interchange. */
export type EdifactInterchangeHeader = z.infer<typeof headerSchema>;

export interface EdifactDocumentInput {
  readonly tree: Node;
  readonly grammar: CodecGrammar;
}

const UNB_FIELDS = (ENVELOPE_RECORDS.UNB?.fields ?? []).map((f) => f.id);
const UNG_FIELDS = (ENVELOPE_RECORDS.UNG?.fields ?? []).map((f) => f.id);

function configError(message: string, details: Record<string, unknown> = {}): SpurError {
  return new SpurError('CONFIG_INVALID', message, { details });
}

const partyComponents = (p: {
  id: string;
  qualifier?: string | undefined;
  routing?: string | undefined;
}): string[] => [p.id, p.qualifier ?? '', p.routing ?? ''];

/**
 * The repetition separator: the header's, else the settings', else the version default (Q-172).
 * The version 4 rule applies to the stored setting, which Q-172 governs. The header's value is
 * what a passthrough read from the UNA (REQ-GRM-006), so it is written back at any version.
 */
function repetitionOf(h: EdifactInterchangeHeader): string | undefined {
  const s = h.settings;
  if (h.repetition !== undefined) return h.repetition;
  if (s.repetitionSeparator === undefined) return defaultSeparators(s.syntaxVersion).repetition;
  if (s.syntaxVersion !== '4') {
    throw configError('A repetition separator needs EDIFACT syntax version 4', {
      syntaxVersion: s.syntaxVersion,
    });
  }
  return s.repetitionSeparator;
}

// SPEC-Q-199
/** A SecretStore reference set without its resolved value is refused, never written empty. */
function checkPasswords(h: EdifactInterchangeHeader): void {
  const missing: string[] = [];
  if (h.settings.recipientReferenceRef !== undefined && h.passwords?.recipient === undefined) {
    missing.push('passwords.recipient');
  }
  if (
    h.settings.groups?.applicationPasswordRef !== undefined &&
    h.passwords?.application === undefined
  ) {
    missing.push('passwords.application');
  }
  if (missing.length > 0) {
    throw configError('An EDIFACT password reference has no resolved value', { missing });
  }
}

/**
 * Writes documents as one interchange from envelope header values (REQ-ENV-002): UNA per the
 * emission option, UNB, optional UNG/UNE around each run of messages of one type, the messages
 * with UNT counts, and UNZ. Counts are filled (REQ-GRM-010); the charset is the syntax
 * identifier's, and characters outside it are `FIELD_INVALID` (REQ-GRM-009). An invalid header
 * throws `CONFIG_INVALID`.
 */
export function writeEdifactInterchange(
  documents: readonly EdifactDocumentInput[],
  header: EdifactInterchangeHeader,
): WriteResult {
  const parsed = headerSchema.safeParse(header);
  if (!parsed.success) {
    throw configError('Invalid EDIFACT interchange header', {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })),
    });
  }
  const h = parsed.data;
  const s = h.settings;
  checkPasswords(h);
  const d = defaultSeparators(s.syntaxVersion);
  const seps = withOptional(
    {
      component: s.separators?.component ?? d.component,
      element: s.separators?.element ?? d.element,
      decimal: s.separators?.decimal ?? d.decimal,
      segment: s.separators?.segment ?? d.segment,
    },
    s.separators === undefined ? d.release : used(s.separators.release),
    repetitionOf(h),
  );
  if (parseUna(formatUna(seps).slice(3)) === undefined) {
    throw configError('EDIFACT separators must be distinct');
  }
  const nonDefault = !sameSeparators(seps, d);
  if (s.unaEmission === 'never' && nonDefault) {
    throw configError('UNA emission never needs the default separators of the syntax version');
  }
  const charset = syntaxCharset(s.syntaxIdentifier);
  if (charset === undefined) {
    throw configError('Unsupported EDIFACT syntax identifier', {
      syntaxIdentifier: s.syntaxIdentifier,
    });
  }
  const writer = new SegmentWriter(seps, charset);
  const emit = s.unaEmission === 'always' || (s.unaEmission === 'when-non-default' && nonDefault);
  let text = emit ? formatUna(seps) : '';
  const unb: Elements = [
    [[s.syntaxIdentifier, s.syntaxVersion]],
    [partyComponents(s.sender)],
    [partyComponents(s.recipient)],
    [[h.date, h.time]],
    [[h.reference]],
    [[h.passwords?.recipient ?? '', s.recipientReferenceQualifier ?? '']],
    [[s.applicationReference ?? '']],
    [[s.processingPriority ?? '']],
    [[s.acknowledgementRequest === true ? '1' : '']],
    [[s.agreementId ?? '']],
    [[s.testIndicator ? '1' : '']],
  ];
  text += writer.segment('UNB', unb, { recordId: 'UNB', nodePath: 'UNB[1]' }, UNB_FIELDS);
  const runs = s.groups === undefined ? [documents] : runsByType(documents);
  runs.forEach((run, i) => {
    const ref = h.groupReferences?.[i] ?? String(i + 1);
    const at = (rec: string) => ({ recordId: rec, nodePath: `${rec}[${i + 1}]` });
    if (s.groups !== undefined) {
      const id = messageId(run[0]?.tree);
      const ung: Elements = [
        [[id['0065'] ?? '']],
        [partyComponents(s.groups.sender)],
        [partyComponents(s.groups.recipient)],
        [[h.date, h.time]],
        [[ref]],
        [[id['0051'] ?? '']],
        [[id['0052'] ?? '', id['0054'] ?? '', id['0057'] ?? '']],
        [[h.passwords?.application ?? '']],
      ];
      text += writer.segment('UNG', ung, at('UNG'), UNG_FIELDS);
    }
    for (const doc of run)
      text += new MessageWriter(doc.grammar.grammar, writer).message(doc.tree).text;
    if (s.groups !== undefined) {
      text += writer.segment('UNE', [[[String(run.length)]], [[ref]]], at('UNE'), ['0060', '0048']);
    }
  });
  const count = s.groups === undefined ? documents.length : runs.length;
  text += writer.segment(
    'UNZ',
    [[[String(count)]], [[h.reference]]],
    { recordId: 'UNZ', nodePath: 'UNZ[1]' },
    ['0036', '0020'],
  );
  return { bytes: writer.encode(text), issues: writer.issues };
}

/** The UNH S009 message identifier of a tree. */
function messageId(tree: Node | undefined): Readonly<Record<string, string>> {
  const value = tree?.c?.find((n) => n.rec === 'UNH')?.f.S009;
  return typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// SPEC-Q-173 (decided 2026-12-21): grouping per run of one message type is confirmed.
/** Consecutive documents of one message type, each run becoming a functional group. */
function runsByType(documents: readonly EdifactDocumentInput[]): EdifactDocumentInput[][] {
  const runs: EdifactDocumentInput[][] = [];
  let last: string | undefined;
  for (const doc of documents) {
    const type = messageId(doc.tree)['0065'] ?? '';
    if (runs.length === 0 || type !== last) runs.push([]);
    (runs.at(-1) as EdifactDocumentInput[]).push(doc);
    last = type;
  }
  return runs;
}

const groupParty = (p: EdifactParty): { id: string; qualifier?: string } => ({
  id: p.id,
  ...(p.qualifier === undefined ? {} : { qualifier: p.qualifier }),
});

const unbParty = (p: EdifactParty): { id: string; qualifier?: string; routing?: string } => ({
  ...groupParty(p),
  ...(p.routing === undefined ? {} : { routing: p.routing }),
});

/** A simple element, or component `sub` of a composite, of a header token. */
function headerValue(
  fields: Readonly<Record<string, FieldValue>> | undefined,
  id: string,
  sub?: string,
): string | undefined {
  const value = fields?.[id];
  if (sub === undefined) return typeof value === 'string' ? value : undefined;
  return typeof value === 'object' && !Array.isArray(value) ? value[sub] : undefined;
}

const optional = <K extends string>(key: K, value: string | undefined) =>
  (value === undefined ? {} : { [key]: value }) as Partial<Record<K, string>>;

// SPEC-Q-173 (decided 2026-12-21), SPEC-Q-199
/**
 * Header values that rewrite a parsed interchange as it came: UNA emitted when it had one, the
 * same separators (the repetition separator in the settings for syntax version 4, else in the
 * header), parties with routing addresses, references, S005 qualifier, processing priority,
 * acknowledgement request, agreement id and test indicator (Q-173). The S005 0022 and first UNG 0058 values go into `passwords`, in memory only (Q-199).
 */
export function edifactHeaderFrom(info: EdifactInterchangeInfo): EdifactInterchangeHeader {
  const e = info.edifact;
  const group = e.groups[0];
  const seps = e.separators;
  const unb = info.header.fields;
  const recipientPassword = headerValue(unb, 'S005', '0022');
  const applicationPassword = headerValue(info.groups[0]?.header.fields, '0058');
  const passwords = {
    ...optional('recipient', recipientPassword),
    ...optional('application', applicationPassword),
  };
  return {
    settings: {
      editype: 'edifact',
      unaEmission: e.una ? 'always' : 'never',
      syntaxIdentifier: e.syntaxIdentifier,
      // Parsed text, not yet the enum: writeEdifactInterchange validates the header with Zod.
      syntaxVersion: e.syntaxVersion as EdifactEnvelopeSettings['syntaxVersion'],
      sender: unbParty(e.sender),
      recipient: unbParty(e.recipient),
      ...optional('recipientReferenceQualifier', headerValue(unb, 'S005', '0025')),
      ...(e.applicationReference === undefined
        ? {}
        : { applicationReference: e.applicationReference }),
      ...optional('processingPriority', headerValue(unb, '0029')),
      ...(headerValue(unb, '0031') === '1' ? { acknowledgementRequest: true } : {}),
      ...optional('agreementId', headerValue(unb, '0032')),
      testIndicator: e.testIndicator,
      ...(group === undefined
        ? {}
        : {
            groups: {
              sender: groupParty(group.sender ?? { id: '' }),
              recipient: groupParty(group.recipient ?? { id: '' }),
            },
          }),
      ...(e.una
        ? {
            separators: {
              component: seps.component,
              element: seps.element,
              decimal: seps.decimal,
              release: seps.release ?? ' ',
              segment: seps.segment,
            },
            ...(e.syntaxVersion === '4' ? optional('repetitionSeparator', seps.repetition) : {}),
          }
        : {}),
    },
    // Before syntax version 4 the setting is refused (Q-172), so the UNA character travels in
    // the header and the interchange is written back as it came (REQ-GRM-006).
    ...(e.una && e.syntaxVersion !== '4' ? optional('repetition', seps.repetition) : {}),
    reference: e.reference,
    date: e.date,
    time: e.time,
    ...(e.groups.length === 0 ? {} : { groupReferences: e.groups.map((g) => g.reference) }),
    ...(Object.keys(passwords).length === 0 ? {} : { passwords }),
  };
}

export interface EdifactCodecOptions {
  /** Most nodes one tokenize's tree may hold, root included; `MAX_TREE_NODES` at most. */
  readonly maxNodes?: number;
}

/**
 * The EDIFACT codec. `scanEnvelope` is `scanEdifactEnvelope` (WP-113). `write` produces one
 * message (UNH..UNT) with the grammar's separators and charset and the UNT count filled;
 * `writeEdifactInterchange` wraps messages in an envelope. `maxNodes` may only lower the node cap;
 * tests use it to reach the cap with small inputs.
 */
export function createEdifactCodec(options: EdifactCodecOptions = {}): EditypeCodec {
  return {
    editype: 'edifact',
    tokenize: (input, grammar) => tokenizeEdifact(input, grammar, options),
    scanEnvelope: scanEdifactEnvelope,
    write(tree: Node, grammar: CodecGrammar): WriteResult {
      const writer = new SegmentWriter(
        grammarSeparators(grammar),
        resolveCharset(grammar.grammar.syntax?.charset),
      );
      const text = new MessageWriter(grammar.grammar, writer).message(tree).text;
      return { bytes: writer.encode(text), issues: writer.issues };
    },
  };
}

export const edifactCodec: EditypeCodec = createEdifactCodec();
