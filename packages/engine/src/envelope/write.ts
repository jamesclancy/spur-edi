import { type CompleteEnvelopeSettings, SpurError, X12_FUNCTIONAL_IDS } from '@spur/domain';
import {
  type CodecRegistry,
  type EdifactInterchangeHeader,
  IDOC_CONTROL_RECORD,
  type Issue,
  type Node,
  serializeDocument,
  type WriteResult,
  writeEdifactInterchange,
  writeX12Interchange,
} from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type { OutboundDocument } from '../parse/stage.ts';
import type { ControlNumbers } from './numbers.ts';

export type X12Settings = Extract<CompleteEnvelopeSettings, { editype: 'x12' }>;
export type EdifactSettings = Extract<CompleteEnvelopeSettings, { editype: 'edifact' }>;
export type IdocSettings = Extract<CompleteEnvelopeSettings, { editype: 'idoc' }>;
export type TradacomsSettings = Extract<CompleteEnvelopeSettings, { editype: 'tradacoms' }>;
export type Content = Pick<OutboundDocument, 'tree' | 'grammar'>;

/** One X12 document in an interchange of its own (REQ-ENV-001). `at` is written in UTC. */
export function writeX12(
  content: Content,
  settings: X12Settings,
  numbers: ControlNumbers,
  options: { test: boolean; at: Date },
): WriteResult {
  const group = {
    controlNumber: numbers.gs,
    documents: [{ ...content, controlNumber: numbers.st }],
  };
  return writeX12Groups([group], settings, numbers.isa, options);
}

/** Documents of one X12 functional group, each with its ST02. */
export interface X12Group {
  /** GS06. */
  controlNumber: string;
  documents: readonly (Content & { controlNumber: string })[];
}

/**
 * X12 documents in one interchange (REQ-ENV-001), a group per GS01 in the given order; the writer
 * fills counts and trailers. Every document of a group must have the group's functional id.
 */
export function writeX12Groups(
  groups: readonly X12Group[],
  settings: X12Settings,
  isa: string,
  { test, at }: { test: boolean; at: Date },
): WriteResult {
  const first = groups[0]?.documents[0];
  if (first === undefined) throw new SpurError('INTERNAL', 'An interchange needs a document');
  const { date, time } = stamp(at);
  return writeX12Interchange(
    {
      settings,
      test,
      controlNumber: isa,
      date,
      time,
      groups: groups.map(({ controlNumber, documents }) => ({
        functionalId: functionalId(documents[0] ?? first, settings),
        controlNumber,
        documents: documents.map((d) => ({ tree: d.tree, controlNumber: d.controlNumber })),
      })),
    },
    first.grammar.grammar,
  );
}

/** A TA1 between ISA and IEA, outside every functional group. */
export function writeTa1(
  { tree }: Content,
  settings: X12Settings,
  numbers: ControlNumbers,
  { test, at }: { test: boolean; at: Date },
): WriteResult {
  const { date, time } = stamp(at);
  const { bytes, issues } = writeX12Interchange(
    { settings, test, controlNumber: numbers.isa, date, time, groups: [] },
    { grammar: 1, editype: 'x12', messageType: 'TA1', version: 1 },
  );
  const { element, segment } = settings.separators;
  // TA104 and TA105 are codes of this engine. TA101 to TA103 are copied from the inbound ISA, and the
  // acknowledgement step makes no TA1 unless each is the digits of its ISA format and holds none of
  // the separators of these settings (Q-446). So no separator can be in them.
  const values = Object.values(tree.c?.[0]?.f ?? {});
  const text = Buffer.from(`${['TA1', ...values].join(element)}${segment}`, 'latin1');
  return {
    bytes: Buffer.concat([bytes.subarray(0, ISA_BYTES), text, bytes.subarray(ISA_BYTES)]),
    issues,
  };
}

/** The fixed length of an ISA with its segment terminator. */
const ISA_BYTES = 106;

/** Messages in one EDIFACT interchange (REQ-ENV-002). `at` is written in UTC. */
export function writeEdifact(
  documents: readonly (Content & { reference: string })[],
  settings: EdifactSettings,
  reference: string,
  { at, passwords }: { at: Date; passwords: NonNullable<EdifactInterchangeHeader['passwords']> },
): WriteResult {
  const { date, time } = stamp(at);
  const written = writeEdifactInterchange(
    documents.map((d) => ({
      tree: withReference(d.tree, d.grammar, d.reference),
      grammar: d.grammar,
    })),
    {
      settings,
      reference,
      date: settings.syntaxVersion === '4' ? date : date.slice(2),
      time,
      passwords,
    },
  );
  const issues = documents
    .filter(({ tree }) => tree.c?.[0]?.rec !== 'UNH')
    .map(
      (): Issue => ({
        code: 'SERIALIZE_INVALID',
        severity: 'error',
        message: 'An EDIFACT document must start with UNH',
      }),
    );
  return { bytes: written.bytes, issues: [...issues, ...written.issues] };
}

/** `CCYYMMDD` and `HHmm` in UTC. */
function stamp(at: Date): { date: string; time: string } {
  const digits = at.toISOString().replace(/\D/g, '');
  return { date: digits.slice(0, 8), time: digits.slice(8, 12) };
}

/**
 * GS01 of a document's transaction set (REQ-ENV-001), or CONFIG_INVALID: the derived id of 850, 810,
 * 856, 997 and 999 first, then the profile's `functionalIds`. SPEC-Q-335: point 2. The profile cannot
 * change a derived id; the schema refuses those keys.
 */
export function functionalId(
  { tree, grammar: { grammar, records } }: Content,
  { functionalIds }: Pick<X12Settings, 'functionalIds'>,
): string {
  const st = firstRecord(tree, 'ST');
  const written = st?.f[records.get('ST')?.fields?.[0]?.id ?? 'ST01'];
  const set = typeof written === 'string' ? written : grammar.syntax?.transactionSetId;
  const key = set ?? '';
  const derived = Object.hasOwn(X12_FUNCTIONAL_IDS, key) ? X12_FUNCTIONAL_IDS[key] : undefined;
  const id =
    derived ??
    (functionalIds !== undefined && Object.hasOwn(functionalIds, key)
      ? functionalIds[key]
      : undefined);
  if (id !== undefined) return id;
  throw new SpurError(
    'CONFIG_INVALID',
    'No functional id (GS01) is known for the transaction set',
    {
      details: { transactionSet: set?.slice(0, 6) ?? null },
    },
  );
}

function firstRecord(node: Node, rec: string): Node | undefined {
  if (node.rec === rec) return node;
  for (const child of node.c ?? []) {
    const found = firstRecord(child, rec);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The message with its reference in UNH and UNT, in place of what the mapping put there. */
function withReference(tree: Node, { records }: EffectiveGrammar, reference: string): Node {
  // 0062 is the first element of UNH and the second of UNT.
  const at: Record<string, number> = { UNH: 0, UNT: 1 };
  const c = tree.c?.map((node) => {
    const index = at[node.rec];
    if (index === undefined) return node;
    const id = records.get(node.rec)?.fields?.[index]?.id ?? '0062';
    return { ...node, f: { ...node.f, [id]: reference } };
  });
  return c === undefined ? tree : { ...tree, c };
}

/**
 * One IDoc (WP-704, section 9 "Envelope data"): its control record carries the profile's partners,
 * ports and types, and `docnum` from the counter, in place of what the mapping put there.
 */
export function writeIdoc(
  { tree, grammar }: Content,
  settings: IdocSettings,
  docnum: string,
  registry: CodecRegistry,
): WriteResult {
  const [first, ...rest] = tree.c ?? [];
  if (first?.rec !== IDOC_CONTROL_RECORD) {
    const message = `An IDoc document must start with ${IDOC_CONTROL_RECORD}`;
    return {
      bytes: new Uint8Array(),
      issues: [{ code: 'SERIALIZE_INVALID', severity: 'error', message }],
    };
  }
  const { sender, receiver, messageType, basicType, extension } = settings;
  const f = {
    DOCNUM: docnum,
    RCVPOR: receiver.port,
    RCVPRT: receiver.partnerType,
    RCVPRN: receiver.partnerNumber,
    SNDPOR: sender.port,
    SNDPRT: sender.partnerType,
    SNDPRN: sender.partnerNumber,
    MESTYP: messageType,
    IDOCTYP: basicType,
    ...(extension === undefined ? {} : { CIMTYP: extension }),
  };
  const control: Node = { rec: IDOC_CONTROL_RECORD, f };
  return serializeDocument({ ...tree, c: [control, ...rest] }, grammar, { registry });
}

/**
 * Messages in one TRADACOMS transmission (WP-703, section 9 "TRADACOMS", Q-741 point 3): STX from
 * the profile, `reference` from the counter as STX element 5, the messages in order, inside one
 * BAT..EOB when the profile asks for it, and END. The codec numbers the MHD references 1..n and
 * fills the MTR and END counts (Q-825), in place of what the mapping put there. `at` is written in
 * UTC.
 */
export function writeTradacoms(
  documents: readonly Content[],
  settings: TradacomsSettings,
  reference: string,
  { at, registry }: { at: Date; registry: CodecRegistry },
): WriteResult {
  const [first] = documents;
  if (first === undefined) throw new SpurError('INTERNAL', 'A transmission needs a document');
  const issues = documents
    .filter(({ tree }) => tree.c?.[0]?.rec !== 'MHD')
    .map(
      (): Issue => ({
        code: 'SERIALIZE_INVALID',
        severity: 'error',
        message: 'A TRADACOMS document must start with MHD',
      }),
    );
  if (issues.length > 0) return { bytes: new Uint8Array(), issues };
  const digits = at.toISOString().replace(/\D/g, '');
  const { syntaxIdentifier, sender, receiver, receiverReference, applicationReference } = settings;
  const party = (code: string | undefined, name: string | undefined) => ({
    ...(code === undefined ? {} : { '01': code }),
    ...(name === undefined ? {} : { '02': name }),
  });
  // Keyed by position (`STX05`, component `01`), whatever names the document's grammar gives.
  const stx: Node = {
    rec: 'STX',
    f: {
      STX01: { '01': syntaxIdentifier, '02': '1' },
      STX02: party(sender.code, sender.name),
      STX03: party(receiver.code, receiver.name),
      STX04: { '01': digits.slice(2, 8), '02': digits.slice(8, 14) },
      STX05: reference,
      ...(receiverReference === undefined ? {} : { STX06: receiverReference }),
      ...(applicationReference === undefined ? {} : { STX07: applicationReference }),
      ...(settings.priority === undefined ? {} : { STX08: settings.priority }),
    },
  };
  // SPEC-Q-887: section 9 gives BAT and EOB no elements to write, so they are written empty.
  const batch = (rec: 'BAT' | 'EOB'): Node[] => (settings.batches === true ? [{ rec, f: {} }] : []);
  const transmission: Node = {
    rec: first.grammar.grammar.messageType,
    f: {},
    c: [
      stx,
      ...batch('BAT'),
      ...documents.map(({ tree }) => ({ ...tree, c: tree.c ?? [] })),
      ...batch('EOB'),
      { rec: 'END', f: {} },
    ],
  };
  return serializeDocument(transmission, first.grammar, { registry });
}
