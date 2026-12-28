import { newId, SpurError } from '@spur/domain';
import type { BlobStore, Clock, SecretStore, TrackingStore } from '@spur/ports';
import type { ReceiveResult, ReceiveSink } from '../src/sink.ts';

/** Default duplicate window of REQ-CH-003: 30 days. */
export const DEFAULT_DUPLICATE_WINDOW_SECONDS = 30 * 86_400;

export interface ReferenceSinkDeps {
  blobs: BlobStore;
  tracking: TrackingStore;
  clock: Clock;
  duplicateWindowSeconds?: number;
}

export interface ReceivedRecord extends ReceiveResult {
  tenantId: string;
  channelId: string;
  filename: string;
  blobKey: string;
}

export interface ReferenceSink extends ReceiveSink {
  /** Every committed receive, in order. */
  readonly received: ReceivedRecord[];
  /** When set, the next receive calls reject with this error (then it is cleared). */
  failNext: Error | undefined;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/**
 * Reference ReceiveSink for P4 tests (Q-051): stores the bytes under `in/` first, then creates
 * the file artifact, then records inbound-seen. It sends no process job. The engine's sink
 * (WP-302) replaces it.
 */
export function createReferenceSink(deps: ReferenceSinkDeps): ReferenceSink {
  const received: ReceivedRecord[] = [];
  const sink: ReferenceSink = {
    received,
    failNext: undefined,
    async receive(tenantId, channel, file, opts) {
      const failure = sink.failNext;
      if (failure !== undefined) {
        sink.failNext = undefined;
        throw failure;
      }
      const now = deps.clock.now();
      const id = opts.artifactId ?? newId(deps.clock);
      if (opts.artifactId !== undefined && (await deps.tracking.getArtifact(tenantId, id))) {
        throw new SpurError('CONFLICT', 'Artifact already exists', { details: { artifactId: id } });
      }
      const key = `t/${tenantId}/in/${now.getUTCFullYear()}/${pad(now.getUTCMonth() + 1)}/${pad(now.getUTCDate())}/${id}`;
      const ref = await deps.blobs.put(key, await file.open(), {
        tenantId,
        artifactId: id,
        contentType: 'application/octet-stream',
      });
      await deps.tracking.createArtifact(tenantId, {
        id,
        kind: 'file',
        direction: 'in',
        stage: 'received',
        runId: opts.runId,
        filename: file.name,
        channelId: channel.id,
        blob: { key },
      });
      const seen = await deps.tracking.recordInboundSeen(tenantId, {
        channelId: channel.id,
        sha256: ref.sha256,
        filename: file.name,
        seenAt: now.toISOString(),
        artifactId: id,
        ttlSeconds: deps.duplicateWindowSeconds ?? DEFAULT_DUPLICATE_WINDOW_SECONDS,
      });
      const record: ReceivedRecord = {
        artifactId: id,
        duplicate: seen.duplicate,
        tenantId,
        channelId: channel.id,
        filename: file.name,
        blobKey: key,
      };
      received.push(record);
      return { artifactId: id, duplicate: seen.duplicate };
    },
  };
  return sink;
}

/** SecretStore over a plain map, for channel tests. Unknown ref: NOT_FOUND. */
export function createStaticSecretStore(
  values: Record<string, Record<string, string>> = {},
): SecretStore & { reads: string[] } {
  const store = new Map(Object.entries(values));
  const reads: string[] = [];
  return {
    reads,
    async get(ref) {
      reads.push(ref);
      const value = store.get(ref);
      if (value === undefined)
        throw new SpurError('NOT_FOUND', 'Unknown secret ref', { details: { ref } });
      return { ...value };
    },
    async put(ref, value) {
      store.set(ref, { ...value });
      return ref;
    },
    async delete(ref) {
      store.delete(ref);
    },
  };
}
