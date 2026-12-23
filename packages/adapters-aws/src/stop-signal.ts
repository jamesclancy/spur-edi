import { ChannelFailure } from '@spur/channels';

/**
 * Runs one SDK call of an outbound send under the deliver stage's stop signal (WP-411). The call
 * is not made once the signal has aborted. An abort while it runs cancels the request, and the SDK
 * does not retry it. Both reject with a `timeout` failure (CHANNEL_UNREACHABLE).
 */
export async function withStopSignal<T>(
  signal: AbortSignal | undefined,
  call: (options: { abortSignal?: AbortSignal }) => Promise<T>,
): Promise<T> {
  if (signal === undefined) return call({});
  // Checked here because the SDK may resolve credentials over the network before it looks.
  if (signal.aborted) throw new ChannelFailure('timeout');
  try {
    return await call({ abortSignal: signal });
  } catch (error) {
    throw signal.aborted ? new ChannelFailure('timeout') : error;
  }
}
