import { type PartnerAttributes, SpurError } from '@spur/domain';
import type { DocumentBoundary, InterchangeInfo } from '@spur/edi-core';
import type { ControlNumberKey, NewArtifactEvent } from '@spur/ports';
import type { StageContext } from '../types.ts';
import { type EnvelopeFacts, envelopeFacts, type PartnerLookup } from './partners.ts';
import type { DocumentPlan, EdiEditype, NumberedEditype } from './plan.ts';

/**
 * Interchange: UNB 0020, ISA13, TRADACOMS STX element 5. Group: UNG 0048, GS06. Message: UNH 0062,
 * ST02.
 */
export type EnvelopeLevel = 'interchange' | 'group' | 'message';

/** One control number of an inbound file. */
export interface EnvelopeNumber {
  readonly level: EnvelopeLevel;
  /** The sending partner, which the number is compared and recorded under. */
  readonly partnerId: string;
  /**
   * SPEC-Q-278: a group or message number with the numbers above it, `<interchange>/<group>/<message>`.
   * Senders count both from 1 in every interchange, so alone they would nearly always be repeats.
   */
  readonly value: string;
  /** The same sender used the number earlier in this file. */
  readonly repeated: boolean;
}

/** The longest standard element has 14 characters. A longer number is broken, and not recorded. */
const MAX_NUMBER = 35;

const escaped = (part: string): string => part.replace(/[%/]/g, encodeURIComponent);

/**
 * Reads the numbers of a file's documents, which must be given in file order. A document whose
 * sender is no known partner has none.
 */
export class NumberScan {
  /** Where each number was first seen. */
  readonly #first = new Map<string, number>();
  readonly #partners: PartnerLookup;

  constructor(partners: PartnerLookup) {
    this.#partners = partners;
  }

  of(
    facts: EnvelopeFacts,
    interchange: InterchangeInfo,
    { range, group, reference }: DocumentBoundary,
  ): EnvelopeNumber[] {
    const { controlNumber } = facts;
    const groupNumber = facts.groupNumber(group);
    const partnerId = this.#partners.find(facts.parties(group).sender);
    if (partnerId === undefined || !usable(controlNumber)) return [];
    const parents = [controlNumber, ...(usable(groupNumber) ? [groupNumber] : [])].map(escaped);
    const number = (level: EnvelopeLevel, value: string, start: number): EnvelopeNumber => {
      const key = JSON.stringify([level, value, partnerId]);
      const first = this.#first.get(key) ?? start;
      this.#first.set(key, first);
      return { level, partnerId, value, repeated: first !== start };
    };
    const groupStart = group === undefined ? undefined : interchange.groups[group]?.range.start;
    return [
      number('interchange', controlNumber, interchange.range.start),
      ...(usable(groupNumber) && groupStart !== undefined
        ? [number('group', parents.join('/'), groupStart)]
        : []),
      ...(usable(reference)
        ? [number('message', [...parents, escaped(reference)].join('/'), range.start)]
        : []),
    ];
  }
}

const usable = (value: string | undefined): value is string =>
  value !== undefined && value !== '' && value.length <= MAX_NUMBER;

/** Every number of a file that is one document. */
export function allNumbers(
  editype: EdiEditype,
  interchanges: readonly InterchangeInfo[],
  partners: PartnerLookup,
): EnvelopeNumber[] {
  const scan = new NumberScan(partners);
  return interchanges.flatMap((interchange) => {
    const facts = envelopeFacts(editype, interchange);
    return interchange.documents.flatMap((document) => scan.of(facts, interchange, document));
  });
}

interface Repeat {
  level: EnvelopeLevel;
  value: string;
  /** The file that used the number first; this file itself when it repeats its own number. */
  firstFileId: string;
}

export interface RecordedNumbers {
  /** Errors by position in the job's documents: message numbers repeated under policy `error`. */
  readonly errors: ReadonlyMap<number, SpurError>;
  /** One warning for all repeats under policy `warn`. */
  readonly events: NewArtifactEvent[];
}

interface Entry {
  readonly number: EnvelopeNumber;
  readonly key: ControlNumberKey;
  readonly policy: NonNullable<PartnerAttributes['duplicateControlNumberPolicy']>;
  /** Position of the first document that holds the number. */
  readonly position: number;
}

/** Store calls at the same time. */
const BATCH = 25;

/** Repeats listed in the warning event; it also has their count. */
const MAX_LISTED = 20;

/**
 * Records the control numbers of the job's documents per sending partner (REQ-ENV-004). They belong
 * to the received file, so a re-run, a retry, a reprocess and the file's other chunk jobs find their
 * own numbers and report nothing. A repeated interchange or group number under policy `error`
 * throws, which fails the file; a repeated message number fails its document.
 */
export async function recordControlNumbers(
  { adapters: { tracking }, job: { tenantId }, config, clock }: StageContext,
  standard: NumberedEditype,
  fileId: string,
  documents: readonly DocumentPlan[],
): Promise<RecordedNumbers> {
  const policies = new Map(
    // SPEC-Q-278: a partner without a policy gets the one that loses no documents.
    config.partners.map((p) => [p.id, p.attributes.duplicateControlNumberPolicy ?? 'warn']),
  );
  const envelopes = new Map<string, Entry>();
  const messages: Entry[] = [];
  for (const [position, { numbers = [] }] of documents.entries()) {
    for (const number of numbers) {
      const { level, partnerId, value, repeated } = number;
      const policy = policies.get(partnerId) ?? 'warn';
      const key = { partnerId, standard, level, direction: 'in' as const, value };
      const entry = { number, key, policy, position };
      if (level === 'message') messages.push(entry);
      else {
        const id = JSON.stringify([partnerId, level, value, repeated]);
        if (!envelopes.has(id)) envelopes.set(id, entry);
      }
    }
  }

  const ownerOf = async ({ number, key }: Entry, write: boolean): Promise<string | undefined> => {
    if (number.repeated) return fileId;
    const found = write
      ? await tracking.recordControlNumber(tenantId, { ...key, artifactId: fileId })
      : await tracking.getControlNumber(tenantId, key);
    return found === null || found.artifactId === fileId ? undefined : found.artifactId;
  };
  const repeatsOf = async (entries: readonly Entry[], write = true) => {
    const repeats: { entry: Entry; repeat: Repeat }[] = [];
    for (let start = 0; start < entries.length; start += BATCH) {
      const batch = entries.slice(start, start + BATCH);
      const owners = await Promise.all(batch.map((entry) => ownerOf(entry, write)));
      for (const [i, entry] of batch.entries()) {
        const firstFileId = owners[i];
        if (firstFileId === undefined) continue;
        const { level, value } = entry.number;
        repeats.push({ entry, repeat: { level, value, firstFileId } });
      }
    }
    return repeats;
  };
  const failOnRepeat = (repeats: Awaited<ReturnType<typeof repeatsOf>>): void => {
    const refused = repeats.find(({ entry }) => entry.policy === 'error');
    if (refused !== undefined) throw duplicate(refused.repeat);
  };

  const outer = [...envelopes.values()];
  // Looked up first: a refused file must not take the numbers of its other interchanges.
  failOnRepeat(
    await repeatsOf(
      outer.filter((e) => e.policy === 'error'),
      false,
    ),
  );
  const repeats = await repeatsOf(outer);
  failOnRepeat(repeats);
  repeats.push(...(await repeatsOf(messages)));

  const errors = new Map<number, SpurError>();
  const warned: Repeat[] = [];
  for (const { entry, repeat } of repeats) {
    if (entry.policy === 'warn') warned.push(repeat);
    else if (!errors.has(entry.position)) errors.set(entry.position, duplicate(repeat));
  }
  if (warned.length === 0) return { errors, events: [] };
  const event: NewArtifactEvent = {
    at: clock.now().toISOString(),
    level: 'warn',
    code: 'DUPLICATE_CONTROL_NUMBER',
    message: 'The sending partner used control numbers of this file before',
    data: { count: warned.length, repeats: warned.slice(0, MAX_LISTED) },
  };
  return { errors, events: [event] };
}

const duplicate = (repeat: Repeat): SpurError =>
  new SpurError(
    'DUPLICATE_CONTROL_NUMBER',
    `The sending partner used the ${repeat.level} control number before`,
    { details: { ...repeat } },
  );
