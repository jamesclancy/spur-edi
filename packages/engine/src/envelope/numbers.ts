import {
  type CompleteEnvelopeSettings,
  EDIFACT_CONTROL_NUMBER_MAX,
  IDOC_NUMBER_MAX,
  TRADACOMS_TRANSMISSION_MAX,
  X12_CONTROL_NUMBER_MAX,
} from '@spur/domain';
import type { TrackingStore } from '@spur/ports';
import type { EdiEditype } from '../parse/plan.ts';

/**
 * Control numbers per level: ISA13, GS06, ST02, UNB 0020, UNH 0062 and IDoc DOCNUM (REQ-ENV-003). `limit` is the
 * highest number the element holds, used when the profile sets no lower one.
 */
const LEVELS = {
  isa: { limit: BigInt(X12_CONTROL_NUMBER_MAX), width: 9 },
  gs: { limit: BigInt(X12_CONTROL_NUMBER_MAX), width: 1 },
  st: { limit: BigInt(X12_CONTROL_NUMBER_MAX), width: 4 },
  unb: { limit: BigInt(EDIFACT_CONTROL_NUMBER_MAX), width: 1 },
  unh: { limit: BigInt(EDIFACT_CONTROL_NUMBER_MAX), width: 1 },
  /** IDoc DOCNUM (Q-742 point 5); the codec fills it with zeros to 16 digits. */
  document: { limit: IDOC_NUMBER_MAX, width: 1 },
  /** TRADACOMS STX element 5, the sender's transmission reference (WP-703, Q-741 point 4). */
  transmission: { limit: BigInt(TRADACOMS_TRANSMISSION_MAX), width: 1 },
} as const;

export type ControlLevel = keyof typeof LEVELS;
export type ControlNumbers = Readonly<Record<ControlLevel, string>>;
/** Wrap-around limits a profile sets, by level (Q-274 point 2). */
export type ControlLimits = Readonly<Partial<Record<ControlLevel, number>>>;

/** The wrap-around limits of resolved envelope settings; an unset level is left out. */
export function controlLimits({ controlNumberLimits }: CompleteEnvelopeSettings): ControlLimits {
  // Each profile's limits are keyed by levels of its own standard.
  return (controlNumberLimits ?? {}) as ControlLimits;
}

/** The levels of each standard, the interchange first. */
export const STANDARD_LEVELS = {
  x12: ['isa', 'gs', 'st'],
  edifact: ['unb', 'unh'],
  idoc: ['document'],
  tradacoms: ['transmission'],
} as const satisfies Record<EnvelopeStandard, readonly ControlLevel[]>;

/**
 * Standards with numbered envelopes: the EDI editypes, IDoc (`ctl:idoc:document:<partner>`) and
 * TRADACOMS (`ctl:tradacoms:transmission:<partner>`; MHD references need no counter, Q-825).
 */
export type EnvelopeStandard = EdiEditype | 'idoc' | 'tradacoms';

/**
 * A counter value as the element carries it: after the level's limit the number is 1 again, the
 * counter itself goes on. SPEC-Q-335: point 3. The limit only changes the number written, so changing
 * it never resets the counter.
 */
export function controlNumber(
  level: ControlLevel,
  value: bigint,
  limits: ControlLimits = {},
): string {
  const { limit: max, width } = LEVELS[level];
  const set = limits[level];
  const limit = set === undefined ? max : BigInt(set);
  return String(((value - 1n) % limit) + 1n).padStart(width, '0');
}

/** Numbers for a trial write, which uses up none. */
export const TRIAL_NUMBERS = Object.fromEntries(
  (Object.keys(LEVELS) as ControlLevel[]).map((level) => [level, controlNumber(level, 1n)]),
) as ControlNumbers;

/**
 * Takes the next number of each level of the partner. The file owns the allocations, so a re-run
 * gets the same numbers. `levels` are the ones the file has. The call index is the document's place
 * in the file: 0 without merging. `limits` are the profile's wrap-around limits.
 */
export async function allocateNumbers(
  tracking: Pick<TrackingStore, 'allocateCounter'>,
  tenantId: string,
  standard: EnvelopeStandard,
  partnerId: string,
  fileId: string,
  levels: readonly ControlLevel[] = STANDARD_LEVELS[standard],
  limits: ControlLimits = {},
): Promise<ControlNumbers> {
  const allocated = await Promise.all(
    levels.map(async (level) => {
      const key = `ctl:${standard}:${level}:${partnerId}`;
      const owner = { artifactId: fileId, callIndex: 0 };
      const value = await tracking.allocateCounter(tenantId, key, owner);
      return [level, controlNumber(level, value, limits)];
    }),
  );
  return { ...TRIAL_NUMBERS, ...Object.fromEntries(allocated) };
}

/**
 * Records the GS06 of each group of an outbound X12 file as a control-number item that names the
 * file, so that a 997 or 999 can find it (CR-034 part 2, Q-274 point 8). The put is conditional,
 * so a re-run writes nothing new.
 */
export async function recordGroupNumbers(
  tracking: Pick<TrackingStore, 'recordControlNumber'>,
  tenantId: string,
  partnerId: string,
  fileId: string,
  groupNumbers: readonly string[],
): Promise<void> {
  for (const value of new Set(groupNumbers)) {
    await tracking.recordControlNumber(tenantId, {
      partnerId,
      standard: 'x12',
      level: 'gs',
      direction: 'out',
      value,
      artifactId: fileId,
    });
  }
}
