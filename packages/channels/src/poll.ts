import { SpurError } from '@spur/domain';
import type { Clock, CompiledChannel, SecretStore } from '@spur/ports';
import { createNameFilter, parseCommonInboundSettings } from './common-settings.ts';
import { toChannelError } from './errors.ts';
import type { ChannelRegistry } from './registry.ts';
import { resolveSecrets } from './secrets.ts';
import type { ReceiveSink } from './sink.ts';
import { type ChannelHealth, type ChannelStateStore, remoteIdHash } from './state.ts';
import type { ChannelCtx, ChannelLogger, IncomingFile } from './types.ts';

/** Default poller lease (REQ-CH-007); renewed while the poll runs. */
export const DEFAULT_POLL_LEASE_SECONDS = 300;

/** Section 16 metric emitted once per failed poll (REQ-CH-011). */
export const CHANNEL_POLL_FAILURES_METRIC = 'ChannelPollFailures';

export interface PollDeps {
  tenantId: string;
  registry: ChannelRegistry;
  secrets: SecretStore;
  /** Tenant-scoped channel state (Q-049). */
  state: ChannelStateStore;
  sink: ReceiveSink;
  clock: Clock;
  logger: ChannelLogger;
  runId: string;
  /** Lease holder id; defaults to the run id. */
  holder?: string;
  leaseSeconds?: number;
  signal?: AbortSignal;
}

export interface PollSkips {
  /** Name did not match `include`. */
  filtered: number;
  /** Left on the remote by an earlier poll and unchanged since (Q-049). */
  remembered: number;
  /** Still being written: changed since the previous listing, or first seen and too young. */
  unstable: number;
  /** Over `maxFilesPerPoll`; picked up by a later poll. */
  limit: number;
  /** Mail messages without an attachment, remembered and not fetched again (WP-406). */
  empty: number;
  /** Mail messages from a sender outside the channel's allowed list (WP-406). */
  sender: number;
}

export interface PollResult {
  status: 'ran' | 'skipped';
  /** Set when `status` is `skipped`: another poller holds the channel lease (REQ-CH-007). */
  skippedReason?: 'lease-held';
  received: number;
  /** Received files the sink reported as duplicates (REQ-CH-003). */
  duplicates: number;
  skipped: PollSkips;
  /** Files whose receive or post-action failed; the remote file is left as it was. */
  failed: number;
  /** Catalogue code of the poll failure, when the poll failed. */
  errorCode?: string;
  /** Health after this poll (REQ-CH-011); absent when skipped. */
  health?: ChannelHealth;
}

const emptyResult = (): PollResult => ({
  status: 'ran',
  received: 0,
  duplicates: 0,
  skipped: { filtered: 0, remembered: 0, unstable: 0, limit: 0, empty: 0, sender: 0 },
  failed: 0,
});

/** Runs `work` over `items` with at most `limit` in flight. */
async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++] as T;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * One poll of an inbound channel (REQ-CH-002, REQ-CH-007, REQ-CH-011). Takes the channel
 * lease, lists, filters, skips files still being written and files left by an earlier poll,
 * receives each file through the sink and only then runs the post-action. Never throws for a
 * channel failure: it records it and returns it in the result.
 */
export async function pollChannel(channel: CompiledChannel, deps: PollDeps): Promise<PollResult> {
  const holder = deps.holder ?? deps.runId;
  const leaseSeconds = deps.leaseSeconds ?? DEFAULT_POLL_LEASE_SECONDS;
  const log = { tenantId: deps.tenantId, runId: deps.runId, channelId: channel.id };
  if (!(await deps.state.takeLease(channel.id, holder, leaseSeconds))) {
    deps.logger.info('channel.poll.skipped', { ...log, reason: 'lease-held' });
    return { ...emptyResult(), status: 'skipped', skippedReason: 'lease-held' };
  }
  try {
    return await runPoll(channel, deps, holder, leaseSeconds);
  } finally {
    await deps.state.releaseLease(channel.id, holder);
  }
}

async function runPoll(
  channel: CompiledChannel,
  deps: PollDeps,
  holder: string,
  leaseSeconds: number,
): Promise<PollResult> {
  const { state, clock, logger } = deps;
  const log = { tenantId: deps.tenantId, runId: deps.runId, channelId: channel.id };
  const result = emptyResult();
  const failures: SpurError[] = [];

  const fail = async (error: SpurError): Promise<PollResult> => {
    const health = await state.recordPollFailure(channel.id, error.code);
    logger.metric?.(CHANNEL_POLL_FAILURES_METRIC, 1, { channelType: channel.type });
    logger.warn('channel.poll.failed', {
      ...log,
      errorCode: error.code,
      consecutiveFailures: health.consecutiveFailures,
    });
    return { ...result, errorCode: error.code, health };
  };

  let listing: IncomingFile[];
  let afterStore: (file: IncomingFile) => Promise<void>;
  let postAction: string;
  let maxFilesPerPoll: number;
  let maxConcurrency: number;
  let minAgeSeconds: number;
  let accept: (name: string) => boolean;
  try {
    const adapter = deps.registry.get(channel.type, 'in');
    const settings = deps.registry.parseSettings(channel.type, 'in', channel.settings);
    const common = parseCommonInboundSettings(settings);
    ({ postAction, maxFilesPerPoll, maxConcurrency, minAgeSeconds } = common);
    accept = createNameFilter(common.include);
    if (adapter.poll === undefined) {
      throw new SpurError('CONFIG_INVALID', 'Channel type does not support polling', {
        details: { type: channel.type },
      });
    }
    const secrets = await resolveSecrets(channel, deps.secrets, adapter);
    const ctx: ChannelCtx = {
      tenantId: deps.tenantId,
      channel,
      runId: deps.runId,
      clock,
      logger,
      signal: deps.signal ?? new AbortController().signal,
      poll: {
        isRemembered: (remoteId, size, modifiedAt) =>
          state.isRemembered(channel.id, remoteId, size, modifiedAt),
        remember: (remoteId, size, modifiedAt) =>
          state.remember(channel.id, remoteId, size, modifiedAt),
        skipped: (reason) => {
          result.skipped[reason]++;
        },
        getValue: (name) => state.getValue(channel.id, name),
        putValue: (name, value) => state.putValue(channel.id, name, value),
      },
    };
    listing = [];
    for await (const file of adapter.poll(ctx, settings, secrets)) listing.push(file);
    afterStore = async (file) => adapter.afterStore?.(file, settings, secrets);
  } catch (error) {
    return fail(toChannelError(error));
  }

  // Classify the listing against the previous one (Q-049).
  const previous = await state.getLastListing(channel.id);
  const now = clock.now().getTime();
  const unsettled: IncomingFile[] = [];
  const ready: IncomingFile[] = [];
  for (const file of listing) {
    if (!accept(file.name)) {
      result.skipped.filtered++;
      continue;
    }
    if (await state.isRemembered(channel.id, file.remoteId, file.size, file.modifiedAt)) {
      result.skipped.remembered++;
      continue;
    }
    const prev = previous.get(remoteIdHash(file.remoteId));
    const modifiedAt = file.modifiedAt?.getTime() ?? null;
    const stable =
      prev === undefined
        ? modifiedAt !== null && now - modifiedAt >= minAgeSeconds * 1000
        : prev.size === (file.size ?? null) && prev.modifiedAt === modifiedAt;
    if (stable) ready.push(file);
    else {
      result.skipped.unstable++;
      unsettled.push(file);
    }
  }
  const batch = ready.slice(0, maxFilesPerPoll);
  for (const file of ready.slice(maxFilesPerPoll)) {
    result.skipped.limit++;
    unsettled.push(file);
  }

  // Receive, then post-action. A failed receive leaves the remote file untouched (NFR-08).
  let renewedAt = now;
  let leaseLost = false;
  await eachLimited(batch, maxConcurrency, async (file) => {
    if (leaseLost) return;
    const at = clock.now().getTime();
    if (at - renewedAt >= (leaseSeconds * 1000) / 2) {
      renewedAt = at;
      if (!(await state.renewLease(channel.id, holder, leaseSeconds))) {
        leaseLost = true;
        failures.push(new SpurError('CONFLICT', 'Channel lease lost during the poll'));
        return;
      }
    }
    let received: { duplicate: boolean };
    try {
      received = await deps.sink.receive(deps.tenantId, channel, file, {
        runId: deps.runId,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      });
    } catch (error) {
      result.failed++;
      failures.push(toChannelError(error));
      unsettled.push(file);
      logger.warn('channel.receive.failed', { ...log, errorCode: toChannelError(error).code });
      return;
    }
    result.received++;
    if (received.duplicate) result.duplicates++;
    try {
      await afterStore(file);
      if (postAction === 'leave') {
        await state.remember(channel.id, file.remoteId, file.size, file.modifiedAt);
      }
    } catch (error) {
      result.failed++;
      failures.push(toChannelError(error));
      logger.warn('channel.post_action.failed', { ...log, errorCode: toChannelError(error).code });
    }
  });

  await state.putLastListing(channel.id, unsettled);
  const [first] = failures;
  if (first !== undefined) return fail(first);
  const health = await state.recordPollSuccess(channel.id);
  logger.info('channel.poll.done', {
    ...log,
    received: result.received,
    failed: result.failed,
    skipped: result.skipped,
  });
  return { ...result, health };
}
