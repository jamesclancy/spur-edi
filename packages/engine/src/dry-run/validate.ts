import { type Editype, SpurError } from '@spur/domain';
import {
  type CodeListSource,
  codeListLookup,
  createCodecRegistry,
  createFieldValidator,
  type Issue,
  type Node,
  parseDocument,
} from '@spur/edi-core';
import type { EffectiveGrammar, StructureNode } from '@spur/grammar';
import type { ConfigSnapshots } from '@spur/ports';
import { parseDocuments } from '@spur/script-runtime/test-bench';
import { GrammarLookup } from '../parse/config.ts';

/** A parse or validation finding of a sample (`parseSample`, the synchronous endpoints). */
export interface SampleIssue {
  code: string;
  severity: Issue['severity'];
  message: string;
  recordId: string | null;
  path: string | null;
  field: string | null;
  /** Segment number (EDI) or line number (CSV, fixed), from the start of the sample. */
  segment: number | null;
  byteOffset: number | null;
}

/** What `checkSample` found. */
export interface SampleCheck {
  /** No issue of severity `error`, and at least one document. */
  ok: boolean;
  documents: number;
  /** The first document's tree; null for an empty sample. */
  tree: Node | null;
  issues: SampleIssue[];
}

/** An issue of the sample as a whole, with no position. */
export const sampleIssue = (code: string, message: string): SampleIssue => ({
  code,
  severity: 'error',
  message,
  recordId: null,
  path: null,
  field: null,
  segment: null,
  byteOffset: null,
});

const shapeOf = (i: Issue): SampleIssue => ({
  code: i.code,
  severity: i.severity,
  message: i.message,
  recordId: i.recordId ?? null,
  path: i.nodePath ?? null,
  field: i.field ?? null,
  segment: i.segment ?? null,
  byteOffset: i.offset ?? null,
});

const isTopLevelRecord = (nodes: readonly StructureNode[] | undefined, record: string): boolean =>
  (nodes ?? []).some((n) => n.record === record);

/**
 * Parses and validates a sample against one grammar: the check behind `parseSample` (WP-503) and
 * `POST /sync/{tenant}/validate` (REQ-API-015), so both report the same issues.
 */
export function checkSample(
  grammar: EffectiveGrammar,
  codeLists: Iterable<CodeListSource>,
  bytes: Uint8Array,
): SampleCheck {
  const validateFields = createFieldValidator({ codeLists: codeListLookup(codeLists) });
  const options = { registry: createCodecRegistry(), validateFields };
  // SPEC-Q-245 SPEC-Q-249: the sample is split into documents at `documentStart` only when
  // that record is a top-level record of the structure (UNH in the EDIFACT packs); a grammar
  // whose structure holds the envelope too (the X12 sample pack: ST inside ISA and GS) is
  // parsed whole, as one document. The test bench applies the same rule.
  const start = grammar.grammar.envelope?.documentStart;
  const parsed =
    start === undefined || isTopLevelRecord(grammar.grammar.structure, start)
      ? parseDocuments(bytes, grammar, options)
      : (({ tree, issues }) => ({ trees: [tree], issues }))(parseDocument(bytes, grammar, options));
  // SPEC-Q-245: as in the test bench (Q-242), a code list the tenant does not have is not
  // checked; the grammar names lists (`edifact_1001`) a tenant rarely loads.
  const issues = parsed.issues.filter((i) => i.kind !== 'codeList.missing').map(shapeOf);
  const trees = parsed.trees.filter((t): t is Node => t !== null && t !== undefined);
  // `ok` means at least one document parsed (REQ-GRM-004): an empty sample, or one with no
  // document in it, is not valid.
  if (trees.length === 0 || bytes.byteLength === 0) {
    issues.push(sampleIssue('NO_DOCUMENT', 'The sample holds no document'));
  }
  return {
    ok: !issues.some((i) => i.severity === 'error'),
    documents: bytes.byteLength === 0 ? 0 : trees.length,
    tree: bytes.byteLength === 0 ? null : (trees[0] ?? null),
    issues,
  };
}

export interface SyncValidateInput {
  tenantId: string;
  /** The grammar's message type, as `?grammar=` names it (Q-963). */
  messageType: string;
  /** A published version; absent means the newest, the tenant's before a shared pack's. */
  version?: number;
  bytes: Uint8Array;
}

export interface SyncValidateResult {
  ok: boolean;
  documents: number;
  issues: SampleIssue[];
}

/**
 * `POST /sync/{tenant}/validate` (REQ-API-015, Q-963): the sample checked against a published
 * grammar of the tenant's current snapshot, as the parse stage finds grammars (REQ-GRM-002). An
 * unknown grammar, or a message type two editypes share, throws NOT_FOUND or FIELD_INVALID with
 * `details.field = 'grammar'`; a tenant without a snapshot throws the snapshots' NOT_FOUND.
 */
export async function syncValidate(
  snapshots: Pick<ConfigSnapshots, 'current'>,
  input: SyncValidateInput,
): Promise<SyncValidateResult> {
  const config = await snapshots.current(input.tenantId);
  const editypes = new Set<Editype>(
    config.grammars.filter((g) => g.messageType === input.messageType).map((g) => g.editype),
  );
  if (editypes.size > 1) {
    // SPEC-Q-1071: `?grammar=` names a message type only; two editypes make it ambiguous.
    throw new SpurError('FIELD_INVALID', 'Several editypes have a grammar of this message type', {
      details: { field: 'grammar' },
    });
  }
  const [editype] = editypes;
  const lookup = new GrammarLookup(config);
  let grammar: EffectiveGrammar | undefined;
  try {
    grammar =
      editype === undefined
        ? undefined
        : input.version === undefined
          ? lookup.find(editype, input.messageType)
          : lookup.at(editype, input.messageType, input.version);
  } catch (error) {
    // A published grammar whose base layer is gone: the sample cannot be checked against it.
    if (error instanceof SpurError && error.code === 'GRAMMAR_INVALID') {
      return { ok: false, documents: 0, issues: [sampleIssue('GRAMMAR_INVALID', error.message)] };
    }
    throw error;
  }
  if (grammar === undefined) {
    throw new SpurError('NOT_FOUND', 'No published grammar has this message type and version', {
      details: { field: 'grammar' },
    });
  }
  const { ok, documents, issues } = checkSample(grammar, config.codeLists, input.bytes);
  return { ok, documents, issues };
}
