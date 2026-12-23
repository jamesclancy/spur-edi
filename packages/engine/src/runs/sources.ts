import {
  createHttpInHandler,
  type HttpInDeps,
  type HttpInHandler,
  type LocaldirWatchDeps,
  type LocaldirWatcher,
  type ParsedS3Object,
  type ReceiveResult,
  type ReceiveSink,
  receiveS3Object,
  type S3ChannelClient,
  watchLocaldir,
} from '@spur/channels';
import { newId, SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import type { RunContext } from './deps.ts';

export type WatchOptions = Omit<
  LocaldirWatchDeps,
  'tenantId' | 'channel' | 'sink' | 'clock' | 'logger' | 'newRunId'
>;

/** Watches the folder of an inbound `localdir` channel; each settled file gets an event run. */
export function watchFolder(
  { deps }: RunContext,
  sink: ReceiveSink,
  tenantId: string,
  channel: CompiledChannel,
  options: WatchOptions = {},
): LocaldirWatcher {
  const { clock } = deps.adapters;
  return watchLocaldir({ ...options, tenantId, channel, sink, clock, logger: deps.log });
}

/**
 * Receives one object of the push inbox under an event run. `parseS3Event` gives the objects of a
 * notification.
 */
export async function receiveInboxObject(
  { deps, snapshots }: RunContext,
  sink: ReceiveSink,
  object: ParsedS3Object,
  client: S3ChannelClient,
  signal?: AbortSignal,
): Promise<ReceiveResult> {
  const { channels } = await snapshots.load(object.tenantId);
  const channel = channels.find((c) => c.id === object.channelId && c.direction === 'in');
  if (channel === undefined) {
    throw new SpurError('NOT_FOUND', 'The inbox object names no active inbound channel', {
      details: { channelId: object.channelId },
    });
  }
  const runId = newId(deps.adapters.clock);
  return receiveS3Object(object, {
    client,
    sink,
    channel,
    runId,
    ...(signal === undefined ? {} : { signal }),
  });
}

/** The `http-in` handler; each accepted request gets an event run. */
export function httpInHandler(
  { deps }: RunContext,
  sink: ReceiveSink,
  options: Pick<HttpInDeps, 'basePath'> = {},
): HttpInHandler {
  const { configSnapshots, secrets, tracking, blobs, clock } = deps.adapters;
  return createHttpInHandler({
    ...options,
    config: configSnapshots,
    secrets,
    sink,
    tracking,
    blobs,
    clock,
    logger: deps.log,
  });
}
