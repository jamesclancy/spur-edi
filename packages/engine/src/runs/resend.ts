import { idempotentArtifactId } from '@spur/channels';
import { SpurError } from '@spur/domain';
import type { Artifact, NewArtifact } from '@spur/ports';
import { channelNamesFiles } from '../deliver/name.ts';
import { newTraceparent } from '../trace.ts';
import { type BulkRun, bulkRun, discardRoot } from './bulk.ts';
import { actorInput, idInput, parseArgument, type RunContext } from './deps.ts';

/** Code of the event on the file artifact of the new delivery. */
export const RESENT_EVENT_CODE = 'RESENT';

/**
 * Delivers the bytes of sent files again (section 8 "Resend"), through `channelId` or else the
 * channel each file went out on. Every delivery is a new file artifact on the same object, a child
 * of the sent one, which stays as it is.
 */
export async function resendFiles(
  context: RunContext,
  tenantId: string,
  ids: readonly string[],
  channelId: string | undefined,
  actor: string,
): Promise<BulkRun> {
  const tenant = parseArgument(idInput, tenantId, 'tenant id');
  const target = parseArgument(idInput.optional(), channelId, 'channel id');
  const by = parseArgument(actorInput, actor, 'actor');
  const { tracking, clock } = context.deps.adapters;
  const { channels } = await context.snapshots.load(tenant);
  const outbound = (id: string | undefined): string => {
    const channel = channels.find((c) => c.id === id && c.direction === 'out');
    if (channel !== undefined) return channel.id;
    throw new SpurError('CONFIG_INVALID', 'No active outbound channel to send on', {
      details: { channelId: id ?? null },
    });
  };
  if (target !== undefined) outbound(target);

  /**
   * Q-267: the name to keep when no template or hook gives one. After the send, `filename` is the
   * name that was used: the artifact's id, a rendered or hook name, or the original name of a
   * passthrough file.
   */
  const originalName = ({ id, channelId: sentOn, filename }: Artifact): string | undefined => {
    const sentVia = channels.find((c) => c.id === sentOn);
    const named = sentVia !== undefined && channelNamesFiles(sentVia);
    return named || filename === id ? undefined : filename;
  };

  return bulkRun(context, tenant, 'resend', ids, async (file, run) => {
    const { kind, direction, stage, status } = file;
    if (kind !== 'file' || direction !== 'out' || stage !== 'sent' || status !== 'ok') {
      throw new SpurError('CONFIG_INVALID', 'Only a sent file can be sent again');
    }
    const id = idempotentArtifactId(file.id, `resend|${run.id}`);
    const via = outbound(target ?? file.channelId);
    const delivery: NewArtifact = {
      id,
      kind,
      direction,
      stage: 'enveloped',
      runId: run.id,
      channelId: via,
      test: file.test,
    };
    const { blob, routeId, editype, messageType, fromPartnerId, toPartnerId } = file;
    const { businessRef, controlRef } = file;
    const filename = originalName(file);
    if (filename !== undefined) delivery.filename = filename;
    if (blob !== undefined) delivery.blob = blob;
    if (routeId !== undefined) delivery.routeId = routeId;
    if (editype !== undefined) delivery.editype = editype;
    if (messageType !== undefined) delivery.messageType = messageType;
    if (fromPartnerId !== undefined) delivery.fromPartnerId = fromPartnerId;
    if (toPartnerId !== undefined) delivery.toPartnerId = toPartnerId;
    if (businessRef !== undefined) delivery.businessRef = businessRef;
    if (controlRef !== undefined) delivery.controlRef = controlRef;
    await tracking.writeChildren(tenant, file.id, [delivery]);
    return {
      queue: 'deliver',
      job: {
        tenantId: tenant,
        artifactId: id,
        stage: 'enveloped',
        attempt: 0,
        runId: run.id,
        traceparent: newTraceparent(),
      },
      prepare: () =>
        tracking.appendEvents(tenant, id, [
          {
            at: clock.now().toISOString(),
            level: 'info',
            code: RESENT_EVENT_CODE,
            message: 'Sent again by an operator',
            data: { fileId: file.id, channelId: via, actor: by },
          },
        ]),
      undo: discardRoot(context, tenant, id),
    };
  });
}
