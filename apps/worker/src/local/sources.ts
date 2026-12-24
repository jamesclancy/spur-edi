import { mkdir } from 'node:fs/promises';
import {
  idempotentArtifactId,
  type LocaldirWatcher,
  parseInboxKey,
  type S3ChannelClient,
} from '@spur/channels';
import { errorFields, type LogSink, type RunFunctions } from '@spur/engine';
import type { CompiledChannel, ConfigSnapshots } from '@spur/ports';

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
 * Starts the event sources of the snapshots' inbound channels (section 8 "Event"): a folder watch
 * per `localdir` channel and, with an inbox bucket, a poll of each channel's inbox prefix that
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
      const watched = channel.type === 'localdir' && folder !== undefined;
      if (watched) {
        watchers.push(
          deps.runs.watchFolder(tenantId, channel, {
            stableMs: deps.stableMs,
            rescanMs: deps.rescanMs,
          }),
        );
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
