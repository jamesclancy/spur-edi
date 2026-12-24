import type { TrackingStore } from '@spur/ports';
import type { EdiEditype } from '../parse/plan.ts';

/**
 * Control numbers per level: ISA13, GS06, ST02, UNB 0020 and UNH 0062 (REQ-ENV-003).
 *
 * SPEC-Q-274: point 2. `limit` is the highest number the element holds; the one after it is 1. The
 * envelope settings have no field for a lower limit.
 */
const LEVELS = {
  isa: { limit: 999_999_999n, width: 9 },
  gs: { limit: 999_999_999n, width: 1 },
  st: { limit: 999_999_999n, width: 4 },
  unb: { limit: 99_999_999_999_999n, width: 1 },
  unh: { limit: 99_999_999_999_999n, width: 1 },
} as const;

export type ControlLevel = keyof typeof LEVELS;
export type ControlNumbers = Readonly<Record<ControlLevel, string>>;

/** The levels of each standard, the interchange first. */
export const STANDARD_LEVELS = {
  x12: ['isa', 'gs', 'st'],
  edifact: ['unb', 'unh'],
} as const satisfies Record<EdiEditype, readonly ControlLevel[]>;

/** A counter value as the element carries it. */
export function controlNumber(level: ControlLevel, value: bigint): string {
  const { limit, width } = LEVELS[level];
  return String(((value - 1n) % limit) + 1n).padStart(width, '0');
}

/** Numbers for a trial write, which uses up none. */
export const TRIAL_NUMBERS = Object.fromEntries(
  (Object.keys(LEVELS) as ControlLevel[]).map((level) => [level, controlNumber(level, 1n)]),
) as ControlNumbers;

/**
 * Takes the next number of each level of the partner. The file owns the allocations, so a re-run
 * gets the same numbers. `levels` are the ones the file has. The call index is the document's place
 * in the file: 0 without merging.
 */
export async function allocateNumbers(
  tracking: Pick<TrackingStore, 'allocateCounter'>,
  tenantId: string,
  standard: EdiEditype,
  partnerId: string,
  fileId: string,
  levels: readonly ControlLevel[] = STANDARD_LEVELS[standard],
): Promise<ControlNumbers> {
  const allocated = await Promise.all(
    levels.map(async (level) => {
      const key = `ctl:${standard}:${level}:${partnerId}`;
      const owner = { artifactId: fileId, callIndex: 0 };
      return [level, controlNumber(level, await tracking.allocateCounter(tenantId, key, owner))];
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
