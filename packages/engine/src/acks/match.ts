import { isSpurError } from '@spur/domain';
import type { FieldValue, Node } from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type { Artifact, ArtifactError, NewArtifactEvent, TrackingStore } from '@spur/ports';
import type { CommitInput } from '../commit.ts';
import { MERGED_EVENT_CODE } from '../flush/stage.ts';
import type {
  DocumentStep,
  ParsedDocument,
  ProcessContext,
  ProcessStep,
  StepOutcome,
} from '../parse/stage.ts';
import type { AckResultWrite } from '../types.ts';
import { layoutOf } from './x12.ts';

// Acknowledgement matching (section 8 stage 6, REQ-ACK-003, CR-034 part 2). An inbound 997 or 999
// finds the outbound X12 file through the outbound control-number item of its GS06 (AK102); a
// CONTRL finds the outbound EDIFACT interchange through GSI1 by its UNB reference (UCI 0020). The
// sender of the acknowledgement is the partner the file went to, so another partner's numbers never
// match. ST02 (AK202) and the UNH references (UCM 0062) only count accepted and rejected documents.

/** Info event on an outbound file: an acknowledgement gave it a result. */
export const ACK_MATCHED_EVENT_CODE = 'ACK_MATCHED';
/** Info event on an outbound file: a later acknowledgement replaced its result (CR-034 point 1). */
export const ACK_REPLACED_EVENT_CODE = 'ACK_REPLACED';
/** Warning on an outbound file: several files had the reference (CR-034 point 2). */
export const ACK_AMBIGUOUS_EVENT_CODE = 'ACK_AMBIGUOUS';
/** Info event on an outbound file: what an acknowledgement that accepted with errors noted. */
export const ACK_NOTES_EVENT_CODE = 'ACK_NOTES';
/** Warning on an inbound acknowledgement that matched no outbound file; it is kept. */
export const ACK_UNMATCHED_EVENT_CODE = 'ACK_UNMATCHED';
/** Info event on an inbound acknowledgement that no translation rule matches (Q-285 point 3). */
export const ACK_NOT_TRANSLATED_EVENT_CODE = 'ACK_NOT_TRANSLATED';

export type AckResult = AckResultWrite['ackState'];

/** Notes kept in one event, so that it stays small. */
const MAX_NOTES = 20;
/** Attempts at an update that meets another writer on the file. */
const UPDATE_ATTEMPTS = 5;

type Verdict = 'accepted' | 'noted' | 'rejected';

/** One acknowledged set or message, or a group or interchange status. */
interface Note {
  readonly ref?: string;
  readonly status: string;
  readonly codes?: string[];
}

interface Reading {
  readonly type: '997' | '999' | 'CONTRL';
  readonly standard: 'x12' | 'edifact';
  /** GS06 or UNB 0020 of the file it acknowledges. */
  readonly reference: string;
  /** The result, given the number of documents the file holds when the reading needs it. */
  readonly result: (documents: () => Promise<number>) => Promise<AckResult>;
  /** What was accepted with errors (CR-034 point 3). */
  readonly notes: readonly Note[];
}

/** The acknowledgement a parsed document is, or undefined for any other document. */
export function readAcknowledgement(tree: Node, grammar: EffectiveGrammar): Reading | undefined {
  const st = find(tree, (n) => n.rec === 'ST');
  const type = st && text(st.f.ST01);
  if (grammar.grammar.editype === 'x12' && (type === '997' || type === '999')) {
    return readX12(type, tree, grammar);
  }
  const unh = find(tree, (n) => n.rec === 'UNH');
  if (grammar.grammar.editype === 'edifact' && unh && component(unh.f.S009, '0065') === 'CONTRL') {
    return readContrl(tree);
  }
  return undefined;
}

// X12 status codes: AK501 and AK901 A accepted, E accepted with errors, P partly accepted (AK901
// only); R, M, W and X reject.
const verdictOf = (code: string | undefined): Verdict | undefined =>
  code === 'A' ? 'accepted' : code === 'E' ? 'noted' : code === undefined ? undefined : 'rejected';

function readX12(type: '997' | '999', tree: Node, grammar: EffectiveGrammar): Reading | undefined {
  const at = layoutOf(grammar);
  const value = (node: Node | undefined, index: number): string | undefined => {
    const id = node && grammar.records.get(node.rec)?.fields?.[index]?.id;
    return id === undefined ? undefined : text(node?.f[id]);
  };
  const values = (node: Node | undefined, from: number): string[] =>
    (grammar.records.get(node?.rec ?? '')?.fields ?? [])
      .slice(from)
      .flatMap((field) => text(node?.f[field.id]) ?? []);
  const reference = value(
    find(tree, (n) => n.rec === at.groupResponse),
    1,
  );
  if (reference === undefined) return undefined;
  const sets = all(tree, (n) => n.rec === at.sets.group).map((loop) => {
    const response = loop.c?.find((n) => n.rec === at.setResponse);
    const status = loop.c?.find((n) => n.rec === at.setStatus);
    const ref = value(response, 1);
    return {
      ...(ref === undefined ? {} : { ref }),
      status: value(status, 0) ?? '',
      codes: values(status, 1),
      segments: (loop.c ?? []).filter((n) => n.rec === at.notes.group).length,
    };
  });
  const group = find(tree, (n) => n.rec === at.groupStatus);
  const groupCode = value(group, 0);
  const notes: Note[] = sets
    .filter((s) => verdictOf(s.status) === 'noted' || s.codes.length > 0 || s.segments > 0)
    .map(({ ref, status, codes }) => ({ ...(ref === undefined ? {} : { ref }), status, codes }));
  if (groupCode === 'E' || values(group, 4).length > 0) {
    notes.push({ status: groupCode ?? '', codes: values(group, 4) });
  }
  const verdicts = sets.flatMap((s) => verdictOf(s.status) ?? []);
  return {
    type,
    standard: 'x12',
    reference,
    notes,
    result: async () => {
      // The group status speaks for the whole group; without one, the sets do.
      if (groupCode === 'P') return 'partial';
      const groupVerdict = verdictOf(groupCode);
      if (groupVerdict !== undefined) return groupVerdict === 'rejected' ? 'rejected' : 'accepted';
      return combine(verdicts);
    },
  };
}

// CONTRL data element 0083 (R.1186 5.5): 4 rejected, 7 acknowledged, 8 received.
const REJECTED = '4';
const ACKNOWLEDGED = '7';

function readContrl(tree: Node): Reading | undefined {
  const uci = find(tree, (n) => n.rec === 'UCI');
  const reference = uci && text(uci.f['0020']);
  if (uci === undefined || reference === undefined) return undefined;
  const action = text(uci.f['0083']);
  const messages = messagesOf(tree);
  const groups = all(tree, (n) => n.rec === 'UCF').map((ucf) => text(ucf.f['0083']));
  const accepted = messages.filter((m) => m.status === ACKNOWLEDGED);
  const rejected = messages.filter((m) => m.status === REJECTED);
  const notes: Note[] = accepted
    .filter((m) => m.codes.length > 0)
    .map(({ ref, status, codes }) => ({ ...(ref === undefined ? {} : { ref }), status, codes }));
  const uciCode = text(uci.f['0085']);
  if (action !== REJECTED && uciCode !== undefined) {
    notes.unshift({ status: action ?? '', codes: [uciCode] });
  }
  return {
    type: 'CONTRL',
    standard: 'edifact',
    reference,
    notes,
    result: async (documents) => {
      // UCI 4 rejects the interchange as a whole (R.1186 1.3.2). SPEC-Q-285: UCI 8 (received)
      // reports no error, so it counts as accepted like 7.
      if (action === REJECTED) return 'rejected';
      const groupsRejected = groups.filter((g) => g === REJECTED).length;
      if (rejected.length === 0 && groupsRejected === 0) return 'accepted';
      if (accepted.length > 0) return 'partial';
      // Only rejections are named: at interchange level UCI 7 acknowledges every message that no
      // UCM rejects (1.3.2), so the file's own count tells all from some.
      if (groupsRejected > 0 && groupsRejected === groups.length) return 'rejected';
      return rejected.length >= (await documents()) ? 'rejected' : 'partial';
    },
  };
}

/** UCM of a CONTRL, with the codes of its errors and of its segment and data element notes. */
function messagesOf(tree: Node): { ref?: string; status: string; codes: string[] }[] {
  const out: { ref?: string; status: string; codes: string[] }[] = [];
  const walk = (nodes: readonly Node[]): void => {
    nodes.forEach((node, i) => {
      if (node.rec === 'UCM') {
        // A UCM starts its segment group: its notes are the siblings that follow it.
        const notes = nodes.slice(i + 1).flatMap((n) => all(n, (m) => m.rec !== 'UCM'));
        const codes = [node, ...notes].flatMap((n) => text(n.f['0085']) ?? []);
        const ref = text(node.f['0062']);
        out.push({
          ...(ref === undefined ? {} : { ref }),
          status: text(node.f['0083']) ?? '',
          codes,
        });
        return;
      }
      walk(node.c ?? []);
    });
  };
  walk(tree.c ?? []);
  return out;
}

function combine(verdicts: readonly Verdict[]): AckResult {
  const rejected = verdicts.filter((v) => v === 'rejected').length;
  if (rejected === 0) return 'accepted';
  return rejected === verdicts.length ? 'rejected' : 'partial';
}

/** The matching step of the process job; it runs before translate (section 8 stage 6). */
export function createAckMatchStep(): ProcessStep {
  return (context) => new AckMatchStep(context);
}

class AckMatchStep implements DocumentStep {
  readonly #context: ProcessContext;

  constructor(context: ProcessContext) {
    this.#context = context;
  }

  async run(document: ParsedDocument): Promise<() => StepOutcome> {
    const reading = readAcknowledgement(document.tree, document.grammar);
    if (reading === undefined) return () => ({});
    const outcome = await this.#match(document, reading);
    return () => outcome;
  }

  async #match({ artifact }: ParsedDocument, reading: Reading): Promise<StepOutcome> {
    const { stage, file: received } = this.#context;
    const { tracking } = stage.adapters;
    const { tenantId } = stage.job;
    const { type, reference } = reading;
    const at = stage.clock.now().toISOString();
    const sender = artifact.fromPartnerId;
    const unmatched = (message: string): StepOutcome => ({
      otherEvents: [
        {
          artifactId: artifact.id,
          events: [
            {
              at,
              level: 'warn',
              code: ACK_UNMATCHED_EVENT_CODE,
              message,
              data: { messageType: type, reference, partnerId: sender ?? null },
            },
          ],
        },
      ],
    });
    if (sender === undefined) return unmatched(`The ${type} names no sending partner`);

    const found = await candidates(tracking, tenantId, sender, reading);
    // CR-034 point 2: the newest file created before the acknowledgement arrived.
    const eligible = found.filter((f) => f.createdAt <= received.createdAt);
    const file = eligible.at(-1);
    if (file === undefined) return unmatched(`The ${type} matches no file sent to the partner`);

    const ackState = await reading.result(() => documentsOf(tracking, file));
    const previous = file.ackState;
    const data = { acknowledgementId: artifact.id, messageType: type, reference };
    const events: NewArtifactEvent[] = [
      {
        at,
        level: 'info',
        code: ACK_MATCHED_EVENT_CODE,
        message: `The partner's ${type} gave the file the result ${ackState}`,
        data: { ...data, ackState, previous },
      },
    ];
    if (found.length > 1) {
      events.push({
        at,
        level: 'warn',
        code: ACK_AMBIGUOUS_EVENT_CODE,
        message: `${found.length} files have the reference; the newest sent before it was matched`,
        data: { ...data, candidates: found.slice(-MAX_NOTES).map((f) => f.id) },
      });
    }
    if (isResult(previous) && previous !== ackState) {
      events.push({
        at,
        level: 'info',
        code: ACK_REPLACED_EVENT_CODE,
        message: `A later ${type} replaced the result ${previous} with ${ackState}`,
        data: { ...data, previous, ackState },
      });
    }
    if (reading.notes.length > 0 && ackState !== 'rejected') {
      events.push({
        at,
        level: 'info',
        code: ACK_NOTES_EVENT_CODE,
        message: `The partner's ${type} accepted with notes`,
        data: { ...data, notes: reading.notes.slice(0, MAX_NOTES) },
      });
    }
    let error: ArtifactError | undefined;
    if (ackState === 'rejected') {
      // SPEC-Q-258 point 2: the file stays `ok`; the error goes on it with the acknowledgement state.
      error = {
        code: 'ACK_REJECTED',
        message: `The partner's ${type} rejected the file`,
        details: data,
      };
      events.push({ at, level: 'error', code: error.code, message: error.message, data });
    }
    return {
      ackResults: [{ artifactId: file.id, ackState, ...(error === undefined ? {} : { error }) }],
      otherEvents: [{ artifactId: file.id, events }],
    };
  }
}

/** The outbound files the acknowledgement may answer, oldest first. */
async function candidates(
  tracking: Pick<TrackingStore, 'getControlNumber' | 'getArtifact' | 'findByControlRef'>,
  tenantId: string,
  partnerId: string,
  { standard, reference }: Reading,
): Promise<Artifact[]> {
  if (standard === 'edifact') return tracking.findByControlRef(tenantId, partnerId, reference);
  const item = await tracking.getControlNumber(tenantId, {
    partnerId,
    standard: 'x12',
    level: 'gs',
    direction: 'out',
    value: gsValue(reference),
  });
  const file = item && (await tracking.getArtifact(tenantId, item.artifactId));
  const sent = file?.direction === 'out' && file.toPartnerId === partnerId;
  return sent && file ? [file] : [];
}

/** GS06 as the envelope writes it: digits without leading zeros (REQ-ENV-003). */
export function gsValue(reference: string): string {
  return /^\d+$/.test(reference) ? String(BigInt(reference)) : reference;
}

/**
 * The documents in an outbound file: one for a file of its own, the batch's count for a merged file,
 * whose parent is its batch's file with the `MERGED` event (WP-306b).
 */
async function documentsOf(
  tracking: Pick<TrackingStore, 'getArtifact' | 'listEvents'>,
  file: Artifact,
): Promise<number> {
  const [parentId] = file.parentIds;
  const parent =
    parentId === undefined ? null : await tracking.getArtifact(file.tenantId, parentId);
  if (parent?.kind !== 'file') return 1;
  let cursor: string | undefined;
  do {
    const page = await tracking.listEvents(file.tenantId, parent.id, cursor ? { cursor } : {});
    const merged = page.items.find((e) => e.code === MERGED_EVENT_CODE);
    const count = merged?.data?.documents;
    if (typeof count === 'number') return count;
    cursor = page.cursor;
  } while (cursor !== undefined);
  return 1;
}

const isResult = (state: Artifact['ackState']): state is AckResult =>
  state === 'accepted' || state === 'partial' || state === 'rejected';

/**
 * Applies one acknowledgement result before the flip. The latest replaces an earlier result (CR-034
 * decision 1). A file that already has it is left alone, so a re-run writes nothing; a write that
 * meets another on the file reads it again.
 */
export async function commitAckResult(
  { adapters: { tracking }, artifact: { tenantId } }: CommitInput,
  { artifactId, ackState, error }: AckResultWrite,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const file = await tracking.getArtifact(tenantId, artifactId);
    if (file === null) return;
    const has =
      file.ackState === ackState && (error === undefined || file.error?.code === error.code);
    if (has) return;
    try {
      await tracking.updateAckState(tenantId, artifactId, {
        from: [file.ackState],
        to: ackState,
        expectVersion: file.version,
        ...(error === undefined ? {} : { error }),
      });
      return;
    } catch (cause) {
      if (!isSpurError(cause) || cause.code !== 'CONFLICT' || attempt >= UPDATE_ATTEMPTS)
        throw cause;
    }
  }
}

function text(value: FieldValue | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first !== '' ? first : undefined;
}

function component(value: FieldValue | undefined, id: string): string | undefined {
  if (value === undefined || typeof value === 'string' || Array.isArray(value)) return undefined;
  const part = value[id];
  return part === '' ? undefined : part;
}

function find(node: Node, test: (n: Node) => boolean): Node | undefined {
  if (test(node)) return node;
  for (const child of node.c ?? []) {
    const found = find(child, test);
    if (found !== undefined) return found;
  }
  return undefined;
}

function all(node: Node, test: (n: Node) => boolean): Node[] {
  return [...(test(node) ? [node] : []), ...(node.c ?? []).flatMap((c) => all(c, test))];
}
