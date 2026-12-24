import { mkdir } from 'node:fs/promises';
import {
  AS2_CHANNEL_TYPE,
  idempotentArtifactId,
  type LocaldirWatcher,
  parseInboxKey,
  type ReceiveSink,
  type S3ChannelClient,
  watchAs2StubInbox,
} from '@spur/channels';
import { errorFields, type LogSink, type RunFunctions } from '@spur/engine';
import type { Clock, CompiledChannel, ConfigSnapshots } from '@spur/ports';

/** The payload bucket and a client for it: where the `s3` inbox objects land (section 7). */
export interface InboxBucket {
  client: S3ChannelClient;
  bucket: string;
}

export interface EventSourceDeps {
  runs: RunFunctions;
  configSnapshots: ConfigSnapshots;
  tenants: readonly string[];
  log: LogSink;
  stableMs: number;
  rescanMs: number;
  /** Present under `SPUR_RUNTIME=local`: the polling twin of S3 inbox events (Q-012). */
  inbox?: InboxBucket | undefined;
  inboxPollMs: number;
  /** A usable AS2 stub root: each inbound `as2` channel's stub inbox is watched (WP-310b). */
  as2Stub?: { stubRoot: string; clock: Clock } | undefined;
}

export interface EventSources {
  /** Inbound channels the sources serve, as `tenantId/channelId`. */
  readonly channels: readonly string[];
  /** Lists every inbox prefix once now (tests); the timer does it every `inboxPollMs`. */
  pollInbox(): Promise<void>;
  close(): Promise<void>;
}

const settingsFolder = (channel: CompiledChannel): string | undefined => {
  const folder = (channel.settings as { folder?: unknown }).folder;
  return typeof folder === 'string' ? folder : undefined;
};

/**
 * The sink of the stub-inbox watches: one event run per file, with a run id derived from the
 * channel and the file's path, size and modified time. A receive that fails leaves its run
 * `running`, and the watcher's next look at the same file goes on in that run, as the inbox poll's
 * repeat does.
 */
function stubInboxSink(runs: RunFunctions): ReceiveSink {
  return {
    receive(tenantId, channel, file, opts) {
      const mark = `${file.remoteId}|${file.size ?? ''}|${file.modifiedAt?.toISOString() ?? ''}`;
      const runId = idempotentArtifactId(channel.id, `as2-stub|${mark}`);
      return runs.eventSink.receive(tenantId, channel, file, { ...opts, runId });
    },
  };
}

/**
 * Starts the event sources of the snapshots' inbound channels (section 8 "Event"): a folder watch
 * per `localdir` channel, a watch of the AS2 stub inbox per `as2` channel when a stub root is
 * usable, and, with an inbox bucket, a poll of each channel's inbox prefix that
 * stands in for S3 event notifications. A tenant without a snapshot is skipped with a warning.
 */
export async function startEventSources(deps: EventSourceDeps): Promise<EventSources> {
  const watchers: LocaldirWatcher[] = [];
  const inboxes: { tenantId: string; channel: CompiledChannel }[] = [];
  const channels: string[] = [];
  for (const tenantId of deps.tenants) {
    let inbound: CompiledChannel[];
    try {
      const config = await deps.configSnapshots.current(tenantId);
      inbound = config.channels.filter((c) => c.direction === 'in');
      // So that the demo folders are there to drop files into and to look at.
      for (const channel of config.channels) {
        const folder = settingsFolder(channel);
        if (channel.type === 'localdir' && folder !== undefined) {
          await mkdir(folder, { recursive: true });
        }
      }
    } catch (error) {
      deps.log.warn('worker.no_snapshot', { tenantId, ...errorFields(error) });
      continue;
    }
    for (const channel of inbound) {
      const folder = settingsFolder(channel);
      let watched = channel.type === 'localdir' && folder !== undefined;
      if (watched) {
        watchers.push(
          deps.runs.watchFolder(tenantId, channel, {
            stableMs: deps.stableMs,
            rescanMs: deps.rescanMs,
          }),
        );
      }
      if (channel.type === AS2_CHANNEL_TYPE && deps.as2Stub !== undefined) {
        try {
          watchers.push(
            await watchAs2StubInbox({
              stubRoot: deps.as2Stub.stubRoot,
              tenantId,
              channel,
              sink: stubInboxSink(deps.runs),
              clock: deps.as2Stub.clock,
              logger: deps.log,
              stableMs: deps.stableMs,
              rescanMs: deps.rescanMs,
            }),
          );
          watched = true;
        } catch (error) {
          deps.log.warn('worker.as2_stub_watch_failed', {
            tenantId,
            channelId: channel.id,
            ...errorFields(error),
          });
        }
      }
      // The inbox is the platform's own drop zone, open to every inbound channel.
      if (deps.inbox !== undefined) inboxes.push({ tenantId, channel });
      if (watched || deps.inbox !== undefined) channels.push(`${tenantId}/${channel.id}`);
    }
  }

  // Keys received or being received by this process; a restart lists them again, and the run id
  // derived from key and time makes such a repeat go on in the first run.
  const seen = new Set<string>();
  const pollInbox = async (): Promise<void> => {
    const inbox = deps.inbox;
    if (inbox === undefined) return;
    for (const { tenantId, channel } of inboxes) {
      const prefix = `t/${tenantId}/inbox/${channel.id}/`;
      let objects: Awaited<ReturnType<S3ChannelClient['list']>>;
      try {
        objects = await inbox.client.list(inbox.bucket, prefix);
      } catch (error) {
        deps.log.warn('worker.inbox_list_failed', {
          tenantId,
          channelId: channel.id,
          ...errorFields(error),
        });
        continue;
      }
      for (const object of objects) {
        const mark = `${object.key}|${object.lastModified.toISOString()}`;
        if (seen.has(mark)) continue;
        seen.add(mark);
        try {
          await deps.runs.receiveInboxObject(
            parseInboxKey(inbox.bucket, object.key, object.size),
            inbox.client,
            { runId: idempotentArtifactId(channel.id, `inbox|${mark}`) },
          );
        } catch (error) {
          // Tried again at the next poll.
          seen.delete(mark);
          deps.log.warn('worker.inbox_receive_failed', {
            tenantId,
            channelId: channel.id,
            ...errorFields(error),
          });
        }
      }
    }
  };

  let polling: Promise<void> = Promise.resolve();
  const timer =
    deps.inbox === undefined || inboxes.length === 0
      ? undefined
      : setInterval(() => {
          polling = polling.then(pollInbox);
        }, deps.inboxPollMs);

  return {
    channels,
    pollInbox: () => {
      polling = polling.then(pollInbox);
      return polling;
    },
    async close() {
      clearInterval(timer);
      for (const watcher of watchers) watcher.close();
      await polling;
    },
  };
}
