import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  AS2_CHANNEL_TYPE,
  createCounterAllocator,
  type OutgoingFile,
  renderFilename,
  resolveSecrets,
  type SendReceipt,
  toChannelError,
} from '@spur/channels';
import { type Editype, SpurError } from '@spur/domain';
import type {
  ArtifactBlobRef,
  ArtifactFields,
  CompiledChannel,
  CompiledPartner,
  NewArtifactEvent,
} from '@spur/ports';
import { putOnce } from '../commit.ts';
import { LEASE_SECONDS, toArtifactError } from '../handler.ts';
import { errorFields } from '../logging.ts';
import type { StageContext, StageDefinition, StageOutcome, StageRequeue } from '../types.ts';
import { ackExpectation, expectsAck } from './ack.ts';
import { as2ObjectKey } from './as2.ts';
import { nextRetry, pendingRetry, waitFor } from './backoff.ts';

/** Code of the artifact event that holds a send's receipt. */
export const SENT_EVENT_CODE = 'SENT';

/** A send stops this long after it started, so its result is recorded under the lease. */
const SEND_TIMEOUT_MS = (LEASE_SECONDS - 30) * 1000;

/** Names a file whose channel has no template. SPEC-Q-267 */
const DEFAULT_TEMPLATE = '{artifactId}';

const CONTENT_TYPES: Partial<Record<Editype, string>> = {
  x12: 'application/edi-x12',
  edifact: 'application/edifact',
  xml: 'application/xml',
  json: 'application/json',
  csv: 'text/csv',
};

/** Deliver (REQ-ENG-050..055): sends one outbound file through its channel. */
export const deliverStage: StageDefinition = {
  queue: 'deliver',
  stage: 'enveloped',
  run: deliver,
};

async function deliver(ctx: StageContext): Promise<StageOutcome | { requeue: StageRequeue }> {
  const { artifact, adapters, clock } = ctx;
  const { tenantId, id } = artifact;
  const waiting = await pendingRetry(adapters.tracking, tenantId, id, SENT_EVENT_CODE);
  if (waiting !== undefined && Date.parse(waiting.retryAt) > clock.now().getTime()) {
    return { requeue: waitFor(waiting, clock.now()) };
  }

  const channel = outboundChannel(ctx);
  const adapter = ctx.channels.get(channel.type, 'out');
  const settings = ctx.channels.parseSettings(channel.type, 'out', channel.settings);
  const secrets = await resolveSecrets(channel, adapters.secrets, adapter);
  const partner = ctx.config.partners.find((p) => p.id === artifact.toPartnerId);
  const filename = waiting?.filename ?? (await nameOf(ctx, channel, partner));
  const file = await outgoingFile(ctx, channel, filename, partner);

  let receipt: SendReceipt;
  try {
    receipt = await adapter.send(
      {
        tenantId,
        channel,
        runId: ctx.job.runId,
        clock,
        logger: ctx.log,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      },
      file,
      settings,
      secrets,
    );
  } catch (cause) {
    return sendFailed(ctx, toChannelError(cause), filename, (waiting?.failures ?? 0) + 1);
  }

  const fields: ArtifactFields = { filename };
  if (expectsAck(artifact, partner)) {
    const tenantMinutes = await ctx.tenantAckSlaMinutes?.(tenantId);
    Object.assign(
      fields,
      ackExpectation(receipt.completedAt, partner?.ackSlaMinutes, tenantMinutes),
    );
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

/**
 * Renders the remote name (REQ-CH-001). Dates come from the artifact's creation time and counters
 * from its own allocations, so a repeated run gets the same name. SPEC-Q-267
 */
function nameOf(
  { artifact, adapters }: StageContext,
  channel: CompiledChannel,
  partner: CompiledPartner | undefined,
): Promise<string> {
  const { tenantId, id, messageType, controlRef, businessRef } = artifact;
  return renderFilename(
    channel.filenameTemplate ?? DEFAULT_TEMPLATE,
    { partner: partner?.code, messageType, controlRef, businessRef, artifactId: id },
    {
      clock: { now: () => new Date(artifact.createdAt) },
      timezone: channel.timezone,
      counter: createCounterAllocator(adapters.tracking, tenantId, id),
    },
  );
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
  const contentType =
    (artifact.editype && CONTENT_TYPES[artifact.editype]) ?? 'application/octet-stream';
  if (channel.type === AS2_CHANNEL_TYPE) {
    // Q-134: the transport sends a stored object under the object's own name.
    const copy = {
      key: as2ObjectKey(blob.key, filename),
      body: bytes,
      meta: { artifactId: id, contentType },
    };
    await putOnce(adapters, artifact.tenantId, copy, new Set([id]));
  }
  return {
    artifactId: id,
    templateValues: { partner: partner?.code, messageType, controlRef, businessRef },
    filename,
    contentType,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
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

/** Waits for the next retry, or ends in `error` when the code or the schedule allows none. */
function sendFailed(
  { clock, log }: StageContext,
  error: SpurError,
  filename: string,
  failures: number,
): StageOutcome | { requeue: StageRequeue } {
  const now = clock.now();
  const retry = error.retryable ? nextRetry(failures, filename, now) : undefined;
  const fields = { ...errorFields(error), failures };
  if (retry === undefined) {
    log.error('deliver.failed', fields);
    return { status: 'error', error: toArtifactError(error), fields: { filename } };
  }
  log.warn('deliver.retry', { ...fields, retryAt: retry.retryAt });
  const event: NewArtifactEvent = {
    at: now.toISOString(),
    level: 'warn',
    code: error.code,
    message: error.message,
    data: { ...retry },
  };
  return { requeue: waitFor(retry, now, [event]) };
}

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
