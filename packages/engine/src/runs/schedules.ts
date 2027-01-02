import { createHash } from 'node:crypto';
import { type DocumentJob, isSpurError, SPUR_ID_NAMESPACE, SpurError } from '@spur/domain';
import type { CompiledConfig, ScheduleStore, TrackingStore } from '@spur/ports';
import { z } from 'zod';
import type { LogSink } from '../logging.ts';

/**
 * UUIDv5 (RFC 9562) of `name` in the Spur namespace, for ids derived from other ids
 * (REQ-CON-007). The same name always gives the same id.
 */
export function derivedId(name: string): string {
  const namespace = Buffer.from(SPUR_ID_NAMESPACE.replaceAll('-', ''), 'hex');
  const hash = createHash('sha1').update(namespace).update(name, 'utf8').digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The schedule of one channel. EventBridge Scheduler names are at most 64 characters, so tenant and
 * channel go into one derived id.
 *
 * The id depends on tenant and channel only, not on who registered it: two local workers that serve
 * the same tenant on one shared runtime register the same ids, so the second overwrites the first's
 * schedules and the first `stop()` removes them for both (WP-718). Give each tenant one worker.
 */
export const scheduleIdOf = (tenantId: string, channelId: string): string =>
  `poll-${derivedId(`schedule|${tenantId}|${channelId}`)}`;

/** A fixed `traceparent`; the ingest handler opens a new trace for every tick. */
const SCHEDULE_TRACEPARENT = '00-00000000000000000000000000000001-0000000000000001-01';

/**
 * The job a channel's schedule sends at each tick: an `ingest` job naming the channel
 * (SPEC-Q-256, decided). Its `runId` only names the schedule: every tick gets a run of its own
 * (SPEC-Q-283).
 */
export function scheduleTarget(tenantId: string, channelId: string): DocumentJob {
  return {
    tenantId,
    artifactId: channelId,
    stage: 'received',
    attempt: 0,
    runId: derivedId(`schedule-run|${tenantId}|${channelId}`),
    traceparent: SCHEDULE_TRACEPARENT,
  };
}

/** Where the schedules last applied are kept, so the next sync can remove stale ones. */
export const SCHEDULES_STATE_NAMESPACE = 'sys.schedules';
const SCHEDULES_STATE_KEY = 'channels';
const SYNC_ATTEMPTS = 5;

const entrySchema = z.object({ cron: z.string(), timezone: z.string() });
const appliedSchema = z.object({
  version: z.number().int(),
  channels: z.record(z.string(), entrySchema),
});
type Applied = z.infer<typeof appliedSchema>;
type Entry = z.infer<typeof entrySchema>;

export interface ScheduleSyncDeps {
  schedules: ScheduleStore;
  tracking: Pick<TrackingStore, 'getState' | 'putState'>;
  log: LogSink;
}

export interface ScheduleSyncOptions {
  /**
   * Sends every schedule again, also of a version that is on record as applied, and removes those of
   * inbound channels without a cron, because the store may not hold what the record says (WP-857).
   * An older version still changes nothing.
   */
  reapply?: boolean;
}

export interface ScheduleSyncResult {
  /** False when a sync of this version or a newer one had already run. */
  applied: boolean;
  /** Channel ids whose schedule was created or changed. */
  upserted: string[];
  /** Channel ids whose schedule was removed. */
  removed: string[];
}

/** Active inbound channels with a cron, by channel id (section 8 "Scheduled"). */
function wantedSchedules(config: CompiledConfig): Record<string, Entry> {
  const wanted: Record<string, Entry> = {};
  for (const channel of config.channels) {
    if (channel.direction !== 'in' || channel.scheduleCron === undefined) continue;
    wanted[channel.id] = { cron: channel.scheduleCron, timezone: channel.timezone };
  }
  return wanted;
}

const sameEntry = (a: Entry | undefined, b: Entry): boolean =>
  a !== undefined && a.cron === b.cron && a.timezone === b.timezone;

/**
 * The recorded entry of a schedule whose upsert or removal failed. The store may hold the old
 * schedule, the new one or none, so this equals no wanted entry: the next sync upserts it again, or
 * removes it.
 */
const UNCERTAIN: Entry = { cron: '', timezone: '' };

const uncertain = (channelIds: readonly string[]): Record<string, Entry> =>
  Object.fromEntries(channelIds.map((id) => [id, UNCERTAIN]));

const inboundIds = (config: CompiledConfig): string[] =>
  config.channels.filter((c) => c.direction === 'in').map((c) => c.id);

/**
 * A sync that failed partway (WP-718). `partial` names the schedules it had created, changed or
 * removed before it failed, so a caller that must undo them (the local worker on a shared runtime)
 * knows them, and `failedChannels` the channels whose schedule failed. The code is the cause's, or `INTERNAL` when the cause is not a SpurError.
 */
export class ScheduleSyncError extends SpurError {
  readonly partial: ScheduleSyncResult;
  readonly failedChannels: readonly string[];

  constructor(
    tenantId: string,
    partial: ScheduleSyncResult,
    failedChannels: readonly string[],
    cause: unknown,
  ) {
    super(
      isSpurError(cause) ? cause.code : 'INTERNAL',
      isSpurError(cause) ? cause.message : 'The schedule sync failed',
      { cause, details: { tenantId } },
    );
    this.partial = partial;
    this.failedChannels = failedChannels;
  }
}

/** The most channel ids in one log line; a scheduler that is down fails all of them. */
const LOGGED_CHANNELS = 10;

/** Log fields naming the channels whose schedule failed; none when the sync failed elsewhere. */
export function failedChannelFields(
  error: unknown,
): { failedChannels: number; channelIds: string[] } | Record<string, never> {
  if (!(error instanceof ScheduleSyncError) || error.failedChannels.length === 0) return {};
  return {
    failedChannels: error.failedChannels.length,
    channelIds: error.failedChannels.slice(0, LOGGED_CHANNELS),
  };
}

/**
 * Brings the schedule store in line with a config snapshot: one schedule per active inbound channel
 * with a cron, none for the others. Call it when a new snapshot version is seen. The schedules it
 * applied are kept in a state entry, because `ScheduleStore` cannot list them; an older version
 * than the one applied last changes nothing. Safe to repeat and to run in parallel.
 *
 * One schedule that fails does not stop the others, and the version then counts as not applied, so
 * a later call finishes it. A failure is thrown as a `ScheduleSyncError` carrying what the sync had
 * done until then.
 */
export async function syncSchedules(
  deps: ScheduleSyncDeps,
  tenantId: string,
  config: CompiledConfig,
  options: ScheduleSyncOptions = {},
): Promise<ScheduleSyncResult> {
  const result: ScheduleSyncResult = { applied: false, upserted: [], removed: [] };
  const failures = new Set<string>();
  try {
    return await syncInto(deps, tenantId, config, options.reapply === true, result, failures);
  } catch (error) {
    throw new ScheduleSyncError(
      tenantId,
      { applied: false, upserted: [...result.upserted], removed: [...result.removed] },
      [...failures],
      error,
    );
  }
}

/** `syncSchedules`, recording into `result`, and the last attempt's failed channels, as it goes. */
async function syncInto(
  deps: ScheduleSyncDeps,
  tenantId: string,
  config: CompiledConfig,
  reapply: boolean,
  result: ScheduleSyncResult,
  failures: Set<string>,
): Promise<ScheduleSyncResult> {
  const { tracking } = deps;
  const wanted = wantedSchedules(config);
  // What this call has put in the schedule store, once it has written to it.
  let mine: Record<string, Entry> | undefined;
  for (let attempt = 0; attempt < SYNC_ATTEMPTS; attempt++) {
    failures.clear();
    const entry = await tracking.getState(tenantId, SCHEDULES_STATE_NAMESPACE, SCHEDULES_STATE_KEY);
    const before = entry === null ? undefined : decodeApplied(entry.value);
    const current = before !== undefined && before.version === config.version;
    const newer =
      before !== undefined && (before.version > config.version || (current && !reapply));
    // Another sync went further: re-apply what it chose, in case this one wrote over it.
    if (newer && mine === undefined) return { ...result, applied: false };
    const recorded = before?.channels ?? {};
    const { channels, errors } = newer
      ? await apply(deps, tenantId, mine ?? {}, recorded, result, failures)
      : await apply(
          deps,
          tenantId,
          reapply ? uncertain([...Object.keys(recorded), ...inboundIds(config)]) : recorded,
          wanted,
          result,
          failures,
        );
    mine = channels;
    const failed = errors.length > 0;
    // A sync that failed in part keeps the old version, so it runs again, and records what it did
    // apply, so the next one repeats only the rest and removes what it no longer wants (WP-858).
    // It is written even when nothing changed, to find out whether another sync went on meanwhile:
    // what this one wrote may then be out of date, its re-applying included.
    const version = failed || newer ? (before?.version ?? 0) : config.version;
    const value: Applied = { version, channels };
    try {
      await tracking.putState(
        tenantId,
        { namespace: SCHEDULES_STATE_NAMESPACE, key: SCHEDULES_STATE_KEY, value },
        entry?.version ?? null,
      );
    } catch (error) {
      if (!isSpurError(error) || error.code !== 'CONFLICT') throw error;
      continue;
    }
    if (failed) throw errors[0];
    if (newer) return { ...result, applied: false };
    result.applied = true;
    deps.log.info('schedules.synced', {
      tenantId,
      version: config.version,
      upserted: result.upserted.length,
      removed: result.removed.length,
    });
    return result;
  }
  throw new SpurError('CONFLICT', 'The schedules changed during every sync attempt', {
    details: { tenantId, version: config.version },
  });
}

function decodeApplied(value: unknown): Applied {
  const parsed = appliedSchema.safeParse(value);
  if (!parsed.success) throw new SpurError('INTERNAL', 'The applied schedules entry is malformed');
  return parsed.data;
}

/**
 * Moves the schedule store from `from` to `to`. One schedule that fails does not stop the others.
 * Returns the schedules the store then holds and the errors.
 */
async function apply(
  { schedules }: ScheduleSyncDeps,
  tenantId: string,
  from: Record<string, Entry>,
  to: Record<string, Entry>,
  result: ScheduleSyncResult,
  failures: Set<string>,
): Promise<{ channels: Record<string, Entry>; errors: unknown[] }> {
  const channels = { ...from };
  const errors: unknown[] = [];
  for (const [channelId, entry] of Object.entries(to)) {
    if (sameEntry(from[channelId], entry)) continue;
    // Another sync could not apply this one either; its retry will.
    if (sameEntry(entry, UNCERTAIN)) {
      channels[channelId] = UNCERTAIN;
      continue;
    }
    try {
      await schedules.upsert(
        scheduleIdOf(tenantId, channelId),
        entry.cron,
        entry.timezone,
        scheduleTarget(tenantId, channelId),
      );
      channels[channelId] = entry;
      if (!result.upserted.includes(channelId)) result.upserted.push(channelId);
    } catch (error) {
      channels[channelId] = UNCERTAIN;
      failures.add(channelId);
      errors.push(error);
    }
  }
  for (const channelId of Object.keys(from)) {
    if (to[channelId] !== undefined) continue;
    try {
      await schedules.remove(scheduleIdOf(tenantId, channelId));
      delete channels[channelId];
      if (!result.removed.includes(channelId)) result.removed.push(channelId);
    } catch (error) {
      channels[channelId] = UNCERTAIN;
      failures.add(channelId);
      errors.push(error);
    }
  }
  return { channels, errors };
}
