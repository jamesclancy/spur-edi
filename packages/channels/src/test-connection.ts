import type { Clock, CompiledChannel, SecretStore } from '@spur/ports';
import { logDestinationRefused, type RefusalScope } from './destination/refusal-log.ts';
import { ChannelFailure, toChannelError } from './errors.ts';
import type { ChannelRegistry } from './registry.ts';
import { resolveSecrets } from './secrets.ts';
import type { ChannelLogger, ChannelTestCtx, ChannelTestResult } from './types.ts';

export const DEFAULT_TEST_TIMEOUT_MS = 15_000;

export interface TestChannelDeps {
  registry: ChannelRegistry;
  secrets: SecretStore;
  clock: Clock;
  logger?: ChannelLogger;
  /** Real-time limit for the adapter's test; on expiry the result is CHANNEL_UNREACHABLE. */
  timeoutMs?: number;
}

/** Rejects with a timeout ChannelFailure after `ms`, unless the promise settles first. */
export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ChannelFailure('timeout')), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs a channel's connection test (REQ-CH-005): resolves the adapter, settings and secrets,
 * runs `adapter.test` with a timeout and measures latency with the Clock port. Never throws:
 * a failure becomes `ok: false` with its catalogue code and safe message. A refusal by the
 * destination policy also logs one `channel.destination-refused` line (WP-414), unless the
 * adapter already logged it, as `http-out` does for its token request.
 */
export async function testChannel(
  channel: CompiledChannel,
  deps: TestChannelDeps,
): Promise<ChannelTestResult> {
  let started: number | undefined;
  const scope: (RefusalScope & ChannelTestCtx) | undefined =
    deps.logger === undefined
      ? undefined
      : { channelId: channel.id, channelType: channel.type, logger: deps.logger };
  try {
    const adapter = deps.registry.get(channel.type, channel.direction);
    const settings = deps.registry.parseSettings(channel.type, channel.direction, channel.settings);
    const secrets = await resolveSecrets(channel, deps.secrets, adapter);
    const start = deps.clock.now().getTime();
    started = start;
    const result = await withTimeout(
      scope === undefined
        ? adapter.test(settings, secrets)
        : adapter.test(settings, secrets, scope),
      deps.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
    );
    const latencyMs = Math.max(0, deps.clock.now().getTime() - start);
    deps.logger?.info('channel.test', {
      channelId: channel.id,
      type: channel.type,
      ok: result.ok,
      errorCode: result.errorCode,
      latencyMs,
    });
    return { ...result, latencyMs };
  } catch (thrown) {
    const error = toChannelError(thrown);
    logDestinationRefused(scope, 'test', error);
    const latencyMs =
      started === undefined ? null : Math.max(0, deps.clock.now().getTime() - started);
    deps.logger?.warn('channel.test', {
      channelId: channel.id,
      type: channel.type,
      ok: false,
      errorCode: error.code,
      latencyMs,
    });
    return { ok: false, latencyMs, errorCode: error.code, message: error.message };
  }
}
