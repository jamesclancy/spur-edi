import {
  type CommonInboundSettings,
  type DuplicatePolicy,
  type IncomingFile,
  idempotentArtifactId,
  parseCommonInboundSettings,
  type ReceiveOptions,
  type ReceiveSink,
} from '@spur/channels';
import { createSnapshotLoader } from '@spur/config-compiler';
import { SpurError } from '@spur/domain';
import type { Artifact, CompiledChannel, Job, QueueName } from '@spur/ports';
import { archiveCopy, archiveKey } from '../archive.ts';
import { planChunks } from '../chunks.ts';
import { type CommitInput, commitStage } from '../commit.ts';
import { LEASE_SECONDS } from '../handler.ts';
import { sendJobs } from '../jobs.ts';
import { fileLimitsOf, hasLargePath, isAboveLambdaCap } from '../large.ts';
import { correlationOf, errorFields, withCorrelation } from '../logging.ts';
import { createMetrics } from '../metrics.ts';
import { inboundLegOf } from '../parse/config.ts';
import { checkRun } from '../runs/complete.ts';
import { sniffEditype } from '../sniff.ts';
import { childTrace, newTraceparent } from '../trace.ts';
import type { EngineDeps, StageOutcome } from '../types.ts';
import { fanOutChunks } from './chunk-artifacts.ts';
import { type FileLimits, readCapped } from './limits.ts';
import { inboundKey, sha256Hex, storeInbound } from './objects.ts';

export interface ReceiveDeps
  extends Pick<
    EngineDeps,
    'adapters' | 'log' | 'metrics' | 'beforeRunCompletes' | 'maxFileBytes' | 'largeFileMaxBytes'
  > {
  /** Channel types the process registered; `runRoute` polls only those whose adapter has `poll`. */
  channels: EngineDeps['channels'];
}

const DAY_SECONDS = 86_400;
const DUPLICATE_MESSAGE =
  'A file with the same name and content was received within the duplicate window';

/**
 * The receive stage (section 8 stage 1) behind every channel (Q-051). The order is bytes, artifact,
 * inbound-seen, archive copy, jobs. `receive` resolves when all of it is done, so a poll touches the
 * remote file only afterwards (REQ-CH-002, NFR-08).
 *
 * Every step may run twice. Without a caller's artifact id, the id comes from the run, the channel
 * and the remote file, so an ingest job that is delivered again goes on where the first one stopped.
 */
export function createReceiveSink(deps: ReceiveDeps): ReceiveSink {
  const { adapters } = deps;
  const { blobs, tracking, clock } = adapters;
  const limits = fileLimitsOf(deps);
  const snapshots = createSnapshotLoader(adapters.configSnapshots);

  return {
    async receive(tenantId, channel, file, opts) {
      const settings = parseCommonInboundSettings(channel.settings);
      const id = receivedArtifactId(channel, file, opts);
      const found = await tracking.getArtifact(tenantId, id);
      if (found !== null && opts.artifactId !== undefined) throw idTaken(id);

      // CR-044: up to the large-file cap; above the Lambda cap the file's jobs go to `large`.
      const bytes = await readCapped(file, limits.largeFileMaxBytes, opts.signal);
      const large = bytes.length > limits.maxFileBytes;
      const sha256 = sha256Hex(bytes);
      const now = clock.now();
      const meta = { tenantId, artifactId: id, contentType: 'application/octet-stream', sha256 };
      const key = found?.blob?.key ?? inboundKey(tenantId, now, id);
      await storeInbound(blobs, key, bytes, meta);

      const inbound = inboundLegOf(await snapshots.load(tenantId), channel.id);
      const legEditype = inbound?.leg.editype;
      const artifact =
        found ??
        (await tracking.createArtifact(tenantId, {
          id,
          kind: 'file',
          direction: 'in',
          stage: 'received',
          runId: opts.runId,
          filename: file.name,
          channelId: channel.id,
          // Without a route the process job fails the file with CONFIG_INVALID.
          ...(inbound === undefined ? {} : { routeId: inbound.route.id }),
          ...(legEditype === undefined ? {} : { editype: legEditype }),
          // The size lets a job of the file that reaches `process` pass it on to `large`.
          blob: large ? { key, length: bytes.length } : { key },
        }));
      // Two callers used one id at the same time, and the other one created the artifact.
      if (artifact.runId !== opts.runId) throw idTaken(id);

      const seen = await tracking.recordInboundSeen(tenantId, {
        channelId: channel.id,
        sha256,
        filename: file.name,
        seenAt: now.toISOString(),
        artifactId: id,
        ttlSeconds: settings.duplicateWindowDays * DAY_SECONDS,
      });
      const firstId = seen.artifactId === id ? undefined : seen.artifactId;
      if (channel.archive) {
        await archiveCopy(blobs, archiveKey(tenantId, channel.id, now, file.name), bytes, meta);
      }

      const receipt = openReceipt(deps, channel, artifact, opts);
      let settled = true;
      if (artifact.status === 'queued' || artifact.status === 'processing') {
        const editype = legEditype ?? sniffEditype(bytes);
        // A large file is scanned and cut into chunks by its process job, on `large`.
        settled = await settle(receipt, settings, firstId, limits, () =>
          editype === undefined || large
            ? undefined
            : fanOutOf({ ...artifact, editype }, planChunks(bytes, editype)),
        );
      }
      // A file that ended here has no job whose handler would check (CR-031).
      if (settled) await checkRun(deps, tenantId, artifact.runId);
      if (found === null) receipt.metrics.emit('FilesReceived', 1);
      receipt.log.info('file.received', { bytes: bytes.length, duplicate: firstId !== undefined });
      return { artifactId: id, duplicate: firstId !== undefined };
    },
  };
}

/** The id of the artifact a receive creates: the caller's, or the same one for every repeat. */
export const receivedArtifactId = (
  channel: CompiledChannel,
  file: Pick<IncomingFile, 'remoteId'>,
  { artifactId, runId }: ReceiveOptions,
): string => artifactId ?? idempotentArtifactId(channel.id, `${runId}|${file.remoteId}`);

const idTaken = (artifactId: string): SpurError =>
  new SpurError('CONFLICT', 'Artifact already exists', { details: { artifactId } });

function fanOutOf(file: Artifact, chunks: ReturnType<typeof planChunks>): StageOutcome | undefined {
  if (chunks.length <= 1) return undefined;
  const { editype } = file;
  return {
    ...fanOutChunks(file, chunks),
    ...(editype === undefined ? {} : { fields: { editype } }),
  };
}

type Receipt = CommitInput & { metrics: ReturnType<typeof createMetrics> };

/** What `commitStage` needs, for a stage that no job started. */
function openReceipt(
  { adapters, log, metrics }: ReceiveDeps,
  channel: CompiledChannel,
  artifact: Artifact,
  { runId }: ReceiveOptions,
): Receipt {
  const trace = childTrace(newTraceparent());
  const job = rootJob({ ...artifact, runId }, trace.traceparent);
  return {
    adapters,
    artifact,
    job,
    trace,
    queue: 'process',
    log: withCorrelation(log, correlationOf(job)),
    metrics: createMetrics(metrics, adapters.clock, { ChannelType: channel.type }),
  };
}

const rootJob = ({ tenantId, id, runId }: Artifact, traceparent: string): Job => ({
  tenantId,
  artifactId: id,
  stage: 'received',
  attempt: 0,
  runId,
  traceparent,
});

/**
 * Ends the receive: the duplicate policy, or the process jobs of the file. True when the file itself
 * is done, false when it waits for its process job.
 */
async function settle(
  receipt: Receipt,
  { duplicatePolicy }: CommonInboundSettings,
  firstId: string | undefined,
  limits: FileLimits,
  plan: () => StageOutcome | undefined,
): Promise<boolean> {
  const { adapters, job } = receipt;
  if (firstId !== undefined) {
    await resendQueued(receipt, firstId, limits);
    if (duplicatePolicy !== 'allow') {
      await refuse(receipt, duplicatePolicy, firstId);
      return true;
    }
  }
  const fanOut = plan();
  if (fanOut === undefined) {
    const queue = processQueueOf(receipt.artifact, limits, adapters.clock.now());
    await sendJobs(adapters.queue, queue, [job]);
    return false;
  }
  await commitLeased(receipt, LEASE_SECONDS, fanOut);
  return true;
}

/**
 * Sends the first file's job again while that file is still `queued`. A sink that died between the
 * inbound-seen item and the job leaves such a file, and its next poll arrives here as a duplicate.
 * If the job was not lost, the lease drops this one. SPEC-Q-269
 */
async function resendQueued(
  { adapters, job, trace }: Receipt,
  firstId: string,
  limits: FileLimits,
): Promise<void> {
  const first = await adapters.tracking.getArtifact(job.tenantId, firstId);
  if (first?.status !== 'queued' || first.stage !== 'received') return;
  await sendJobs(adapters.queue, processQueueOf(first, limits, adapters.clock.now()), [
    rootJob(first, trace.traceparent),
  ]);
}

/** `large` for a queued file above the Lambda cap (CR-044), `process` otherwise. */
const processQueueOf = (file: Artifact, limits: FileLimits, now: Date): QueueName =>
  hasLargePath(limits) && isAboveLambdaCap(file, limits, now) ? 'large' : 'process';

/** REQ-CH-003 `skip` and `error`: the duplicate ends here, with no process job. */
async function refuse(
  receipt: Receipt,
  policy: Exclude<DuplicatePolicy, 'allow'>,
  firstArtifactId: string,
): Promise<void> {
  const { adapters, artifact, log, metrics } = receipt;
  const { tenantId, id, version } = artifact;
  const code = 'DUPLICATE_FILE';
  const details = { firstArtifactId };
  if (policy === 'error') {
    // The shortest lease: a run that dies before the next write must not block the re-run.
    const error = { code, message: DUPLICATE_MESSAGE, details } as const;
    await commitLeased(receipt, 1, { status: 'error', error });
    metrics.emit('Errors', 1, { Code: code });
    return;
  }
  await adapters.tracking.transitionStatus(tenantId, id, {
    from: 'queued',
    to: 'discarded',
    expectVersion: version,
  });
  const at = adapters.clock.now().toISOString();
  try {
    await adapters.tracking.appendEvents(tenantId, id, [
      { at, level: 'info', code, message: DUPLICATE_MESSAGE, data: details },
    ]);
  } catch (error) {
    // As in `commitStage`: the file is settled, so failing the receive would repair nothing.
    log.error('stage.events_lost', { ...errorFields(error), count: 1 });
  }
}

/** Commits an outcome of the file itself. Without a lease, another run is at work on it. */
async function commitLeased(
  receipt: Receipt,
  leaseSeconds: number,
  outcome: StageOutcome,
): Promise<void> {
  const { adapters, artifact } = receipt;
  const leased = await adapters.tracking.takeLease(
    artifact.tenantId,
    artifact.id,
    { stage: 'received' },
    leaseSeconds,
  );
  if (leased !== null) await commitStage({ ...receipt, artifact: leased }, outcome);
}
