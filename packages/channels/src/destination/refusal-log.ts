import { channelFailureOf } from '../errors.ts';
import type { ChannelCtx, ChannelLogger } from '../types.ts';
import { DestinationRefused } from './policy.ts';

/** What a channel was doing when the destination policy refused the connection. */
export type RefusalOperation = 'test' | 'token' | 'send' | 'poll';

/** The channel a refusal belongs to, and where its log line goes. */
export interface RefusalScope {
  /** The channel id, when known. */
  channelId?: string | undefined;
  channelType: string;
  logger: ChannelLogger;
}

// Refusals already logged, so a refusal seen by the adapter and again by testChannel is one line.
const logged = new WeakSet<DestinationRefused>();

/** The policy refusal behind an error, raw or mapped to a catalogue error; else undefined. */
export function destinationRefusalOf(error: unknown): DestinationRefused | undefined {
  const failure = channelFailureOf(error);
  return failure instanceof DestinationRefused ? failure : undefined;
}

/**
 * Writes one `channel.destination-refused` line for a refusal by the destination policy
 * (REQ-SEC-012, REQ-CON-008, WP-414): channel id and type, the operation and the reason code.
 * Never the host, address, URL, payload or secrets: the reason code is a range name of the
 * table. A refusal is logged once, however many callers see it. Returns whether `error` was a
 * refusal.
 */
export function logDestinationRefused(
  scope: RefusalScope | undefined,
  operation: RefusalOperation,
  error: unknown,
): boolean {
  const refusal = destinationRefusalOf(error);
  if (refusal === undefined) return false;
  if (scope === undefined || logged.has(refusal)) return true;
  logged.add(refusal);
  scope.logger.warn('channel.destination-refused', {
    ...(scope.channelId === undefined ? {} : { channelId: scope.channelId }),
    channelType: scope.channelType,
    operation,
    reason: refusal.reason,
  });
  return true;
}

/** Logs a refusal on the path of one poll or send, with the channel of `ctx` and its logger. */
function logRefusalOf(ctx: ChannelCtx, operation: 'poll' | 'send', error: unknown): void {
  // The scope is read only for a refusal, so other failures never touch `ctx.channel`.
  if (destinationRefusalOf(error) === undefined) return;
  try {
    const scope = { channelId: ctx.channel.id, channelType: ctx.channel.type, logger: ctx.logger };
    logDestinationRefused(scope, operation, error);
  } catch {
    // A partial context or a failing logger must never hide the refusal from the caller.
  }
}

/**
 * Wraps an adapter's `send` so a destination refusal on its path writes the shared
 * `channel.destination-refused` line with operation `send` (WP-716). The error is rethrown
 * unchanged.
 */
export function logSendRefusals<A extends unknown[], R>(
  send: (ctx: ChannelCtx, ...rest: A) => Promise<R>,
): (ctx: ChannelCtx, ...rest: A) => Promise<R> {
  return async (ctx, ...rest) => {
    try {
      return await send(ctx, ...rest);
    } catch (error) {
      logRefusalOf(ctx, 'send', error);
      throw error;
    }
  };
}

/**
 * Wraps an adapter's `poll` so a destination refusal while it lists writes the shared
 * `channel.destination-refused` line with operation `poll` (WP-716). The error is rethrown
 * unchanged.
 */
export function logPollRefusals<A extends unknown[], T>(
  poll: (ctx: ChannelCtx, ...rest: A) => AsyncIterable<T>,
): (ctx: ChannelCtx, ...rest: A) => AsyncIterable<T> {
  return async function* (ctx, ...rest) {
    try {
      yield* poll(ctx, ...rest);
    } catch (error) {
      logRefusalOf(ctx, 'poll', error);
      throw error;
    }
  };
}
