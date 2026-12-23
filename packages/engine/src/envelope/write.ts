import { type CompleteEnvelopeSettings, SpurError } from '@spur/domain';
import {
  type EdifactInterchangeHeader,
  type Issue,
  type Node,
  type WriteResult,
  writeEdifactInterchange,
  writeX12Interchange,
} from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type { OutboundDocument } from '../parse/stage.ts';
import type { ControlNumbers } from './numbers.ts';

type X12Settings = Extract<CompleteEnvelopeSettings, { editype: 'x12' }>;
type EdifactSettings = Extract<CompleteEnvelopeSettings, { editype: 'edifact' }>;
type Content = Pick<OutboundDocument, 'tree' | 'grammar'>;

/** GS01 by transaction set (REQ-ENV-001). SPEC-Q-274: point 3, other sets have no place to say it. */
const FUNCTIONAL_IDS = new Map([
  ['850', 'PO'],
  ['810', 'IN'],
  ['856', 'SH'],
  ['997', 'FA'],
]);

/** One X12 document in an interchange of its own (REQ-ENV-001). `at` is written in UTC. */
export function writeX12(
  { tree, grammar }: Content,
  settings: X12Settings,
  numbers: ControlNumbers,
  { test, at }: { test: boolean; at: Date },
): WriteResult {
  const { date, time } = stamp(at);
  return writeX12Interchange(
    {
      settings,
      test,
      controlNumber: numbers.isa,
      date,
      time,
      groups: [
        {
          functionalId: functionalId(tree, grammar),
          controlNumber: numbers.gs,
          documents: [{ tree, controlNumber: numbers.st }],
        },
      ],
    },
    grammar.grammar,
  );
}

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

function functionalId(tree: Node, { grammar, records }: EffectiveGrammar): string {
  const st = firstRecord(tree, 'ST');
  const written = st?.f[records.get('ST')?.fields?.[0]?.id ?? 'ST01'];
  const set = typeof written === 'string' ? written : grammar.syntax?.transactionSetId;
  const id = FUNCTIONAL_IDS.get(set ?? '');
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
