import { Readable } from 'node:stream';
import {
  AS2_CHANNEL_TYPE,
  type OutgoingFile,
  resolveSecrets,
  type SendReceipt,
  toChannelError,
} from '@spur/channels';
import { SpurError } from '@spur/domain';
import type {
  ArtifactBlobRef,
  ArtifactFields,
  CompiledChannel,
  CompiledPartner,
  NewArtifactEvent,
} from '@spur/ports';
import { archiveCopy, archiveKey } from '../archive.ts';
import { putOnce } from '../commit.ts';
import { contentTypeOf } from '../content-types.ts';
import { LEASE_SECONDS, toArtifactError } from '../handler.ts';
import { type HookError, isHookError } from '../hooks/index.ts';
import { errorFields } from '../logging.ts';
import { sha256Hex } from '../receive/objects.ts';
import type {
  NotRunContext,
  StageContext,
  StageDefinition,
  StageOutcome,
  StageRequeue,
} from '../types.ts';
import { ackExpectation, expectsAck } from './ack.ts';
import { as2ObjectKey } from './as2.ts';
import { deliveryHistory, nextRetry, type UploadData, waitFor } from './backoff.ts';
import { nameOf } from './name.ts';

/** Code of the artifact event that holds a send's receipt. */
export const SENT_EVENT_CODE = 'SENT';

/** A send stops this long after it started, so its result is recorded under the lease. */
const SEND_TIMEOUT_MS = (LEASE_SECONDS - 30) * 1000;

/** Code of the event of a repeated attempt that starts to upload. */
const UPLOAD_STARTED_CODE = 'UPLOAD_STARTED';

/** Code of the event of a first attempt that ended before it uploaded anything. */
const NOT_SENT_CODE = 'NOT_SENT';

/** The version of a file artifact under its first lease: created, then leased. */
const FIRST_LEASE_VERSION = 2;

/** Deliver (REQ-ENG-050..055): sends one outbound file through its channel. */
export const deliverStage: StageDefinition = {
  queue: 'deliver',
  stage: 'enveloped',
  run: deliver,
  // Without this record the next attempt would take the failure for a crash, and might skip.
  notRun: async (ctx) => {
    if (isFirstAttempt(ctx)) await recordNotSent(ctx);
  },
};

/** What is known about uploads of the file, for the skip rule of REQ-ENG-006 (Q-267). */
interface Upload {
  /** No earlier run has leased the file. */
  readonly first: boolean;
  /** This attempt gave the bytes to the adapter. */
  opened: boolean;
}

const isFirstAttempt = ({ artifact }: NotRunContext): boolean =>
  artifact.version <= FIRST_LEASE_VERSION;

async function deliver(ctx: StageContext): Promise<StageOutcome | { requeue: StageRequeue }> {
  const upload: Upload = { first: isFirstAttempt(ctx), opened: false };
  try {
    return await attempt(ctx, upload);
  } catch (error) {
    if (upload.first && !upload.opened) await recordNotSent(ctx);
    throw error;
  }
}

/** Never throws: the caller already has the error that ended the attempt. */
async function recordNotSent(ctx: NotRunContext): Promise<void> {
  const { artifact, adapters, log } = ctx;
  try {
    await adapters.tracking.appendEvents(artifact.tenantId, artifact.id, [notSentEvent(ctx)]);
  } catch (cause) {
    log.warn('deliver.event_lost', errorFields(cause));
  }
}

async function attempt(
  ctx: StageContext,
  upload: Upload,
): Promise<StageOutcome | { requeue: StageRequeue }> {
  const { artifact, adapters, clock } = ctx;
  const { tenantId, id } = artifact;
  const history = await deliveryHistory(adapters.tracking, tenantId, id, SENT_EVENT_CODE);
  const waiting = history.pending;
  if (waiting !== undefined && Date.parse(waiting.retryAt) > clock.now().getTime()) {
    return { requeue: waitFor(waiting, clock.now()) };
  }

  const channel = outboundChannel(ctx);
  const adapter = ctx.channels.get(channel.type, 'out');
  const settings = ctx.channels.parseSettings(channel.type, 'out', channel.settings);
  const secrets = await resolveSecrets(channel, adapters.secrets, adapter);
  const partner = ctx.config.partners.find((p) => p.id === artifact.toPartnerId);
  // SPEC-Q-389: a channel's filename hook names the file; see `nameOf`.
  let filename: string;
  try {
    filename = waiting?.filename ?? (await nameOf(ctx, channel, artifact));
  } catch (error) {
    if (!isHookError(error)) throw error;
    return hookFailed(ctx, error, upload);
  }
  // An attempt that left no event crashed, failed after its upload, or could not store the event.
  // Whether it sent the file is unknown.
  const mayHaveSent = !upload.first && history.uploadStarted !== false;
  const outgoing = await outgoingFile(ctx, channel, filename, partner);
  const file: OutgoingFile = {
    ...outgoing,
    mayHaveSent,
    open: async () => {
      // The first attempt writes nothing here, to stay within the write budget (REQ-TRK-002).
      if (!upload.first && !mayHaveSent) {
        await adapters.tracking.appendEvents(tenantId, id, [startedEvent(ctx)]);
      }
      upload.opened = true;
      return outgoing.open();
    },
  };

  let receipt: SendReceipt;
  try {
    receipt = await adapter.send(
      {
        tenantId,
        channel,
        runId: ctx.artifact.runId,
        clock,
        logger: ctx.log,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      },
      file,
      settings,
      secrets,
    );
  } catch (cause) {
    const failures = (waiting?.failures ?? 0) + 1;
    const started = mayHaveSent || upload.opened;
    return sendFailed(ctx, toChannelError(cause), filename, failures, started);
  }

  const fields: ArtifactFields = { filename };
  if (partner !== undefined && expectsAck(artifact, partner)) {
    Object.assign(fields, ackExpectation(receipt.completedAt, partner.ackSlaMinutes));
  }
  ctx.metrics.emit('FilesSent', 1, { ChannelType: channel.type });
  return { stage: 'sent', fields, events: [receiptEvent(receipt, channel)] };
}

function outboundChannel({ artifact, config }: StageContext): CompiledChannel {
  const channel = config.channels.find((c) => c.id === artifact.channelId);
  if (channel === undefined || channel.direction !== 'out') {
    throw new SpurError('CONFIG_INVALID', 'The file has no active outbound channel', {
      details: { channelId: artifact.channelId ?? null },
    });
  }
  return channel;
}

async function outgoingFile(
  ctx: StageContext,
  channel: CompiledChannel,
  filename: string,
  partner: CompiledPartner | undefined,
): Promise<OutgoingFile> {
  const { artifact, adapters } = ctx;
  const { id, blob, messageType, controlRef, businessRef } = artifact;
  if (blob === undefined) {
    throw new SpurError('NOT_FOUND', 'The outbound file has no stored object');
  }
  const bytes = await readBytes(ctx, blob);
  const contentType = contentTypeOf(artifact.editype);
  if (channel.type === AS2_CHANNEL_TYPE) {
    // Q-134: the transport sends a stored object under the object's own name. A resend shares the
    // object of the file it repeats, and so the copy, which belongs to that file.
    const owner = blob.key.slice(blob.key.lastIndexOf('/') + 1);
    const copy = {
      key: as2ObjectKey(blob.key, filename),
      body: bytes,
      meta: { artifactId: owner, contentType },
    };
    await putOnce(adapters, artifact.tenantId, copy, new Set([owner]));
  }
  const sha256 = sha256Hex(bytes);
  if (channel.archive) {
    // Q-665: send archives every file of the channel, as receive does. Q-667: the copy comes before
    // the send: a failed copy fails the attempt before the upload, so it is never sent twice. The
    // month is the artifact's creation month, so a retry in the next month finds its copy.
    const key = archiveKey(artifact.tenantId, channel.id, new Date(artifact.createdAt), filename);
    await archiveCopy(adapters.blobs, key, bytes, {
      tenantId: artifact.tenantId,
      artifactId: id,
      contentType,
      sha256,
    });
  }
  return {
    artifactId: id,
    templateValues: { partner: partner?.code, messageType, controlRef, businessRef },
    filename,
    contentType,
    size: bytes.length,
    sha256,
    open: async () => Readable.from([bytes]),
  };
}

async function readBytes(
  { adapters }: StageContext,
  { key, offset, length }: ArtifactBlobRef,
): Promise<Buffer> {
  const range = length === undefined ? undefined : { offset: offset ?? 0, length };
  const chunks: Buffer[] = [];
  for await (const chunk of await adapters.blobs.get(key, range)) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/**
 * CR-030 decision 3, SPEC-Q-390: a failing filename hook ends the file in `error` before anything is
 * sent. The mapping codes are not retryable (REQ-ENG-007) and the backoff is for channel failures,
 * so no retry is scheduled; an operator retry runs the hook again.
 */
function hookFailed(ctx: StageContext, error: HookError, upload: Upload): StageOutcome {
  ctx.log.error('deliver.hook_failed', errorFields(error));
  const failure = toArtifactError(error);
  if (error.tenantCode !== undefined) failure.tenantCode = error.tenantCode;
  return { status: 'error', error: failure, events: upload.first ? [notSentEvent(ctx)] : [] };
}

/** Waits for the next retry, or ends in `error` when the code or the schedule allows none. */
function sendFailed(
  ctx: StageContext,
  error: SpurError,
  filename: string,
  failures: number,
  uploadStarted: boolean,
): StageOutcome | { requeue: StageRequeue } {
  const { clock, log } = ctx;
  const now = clock.now();
  const retry = error.retryable ? nextRetry(failures, filename, now) : undefined;
  const fields = { ...errorFields(error), failures };
  if (retry === undefined) {
    log.error('deliver.failed', fields);
    const events = failures === 1 && !uploadStarted ? [notSentEvent(ctx)] : [];
    return { status: 'error', error: toArtifactError(error), fields: { filename }, events };
  }
  log.warn('deliver.retry', { ...fields, retryAt: retry.retryAt });
  const event: NewArtifactEvent = {
    at: now.toISOString(),
    level: 'warn',
    code: error.code,
    message: error.message,
    data: { ...retry, uploadStarted },
  };
  return { requeue: waitFor(retry, now, [event]) };
}

const uploadEvent = (
  { clock }: Pick<StageContext, 'clock'>,
  code: string,
  message: string,
  data: UploadData,
): NewArtifactEvent => ({ at: clock.now().toISOString(), level: 'info', code, message, data });

const startedEvent = (ctx: StageContext): NewArtifactEvent =>
  uploadEvent(ctx, UPLOAD_STARTED_CODE, 'The upload started', { uploadStarted: true });

const notSentEvent = (ctx: NotRunContext): NewArtifactEvent =>
  uploadEvent(ctx, NOT_SENT_CODE, 'The attempt ended before the upload', { uploadStarted: false });

function receiptEvent(receipt: SendReceipt, channel: CompiledChannel): NewArtifactEvent {
  const { startedAt, completedAt, ...rest } = receipt;
  return {
    at: completedAt.toISOString(),
    level: 'info',
    code: SENT_EVENT_CODE,
    message: receipt.alreadyPresent ? 'The file was already at the remote' : 'The file was sent',
    data: {
      ...rest,
      channelId: channel.id,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
    },
  };
}
