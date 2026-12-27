import { SpurError } from '@spur/domain';
import type { TrackingStore } from '@spur/ports';
import { logSendRefusals } from '../destination/index.ts';
import { toChannelError } from '../errors.ts';
import { sendStep, throwIfStopped } from '../stop.ts';
import type { ChannelCtx, OutboundChannelAdapter, OutgoingFile } from '../types.ts';
import { parseOutboundKey } from './mdn.ts';
import {
  AS2_CHANNEL_TYPE,
  AS2_SECRET_FIELDS,
  type As2OutboundSettings,
  as2OutboundSettingsSchema,
} from './settings.ts';
import type { As2Transport } from './transport.ts';

/** Finds the stored outbound object (section 7 `out/` key) of the file being sent. */
export type As2ObjectKeyResolver = (ctx: ChannelCtx, file: OutgoingFile) => Promise<string>;

export interface As2OutboundOptions {
  transport: As2Transport;
  /**
   * Reads the file artifact's blob key. Used when `resolveObjectKey` is not given; one of the
   * two is required.
   */
  tracking?: Pick<TrackingStore, 'getArtifact'>;
  resolveObjectKey?: As2ObjectKeyResolver;
}

/** The default resolver: the file artifact's own blob, which deliver stored under `out/`. */
export function artifactObjectKeyResolver(
  tracking: Pick<TrackingStore, 'getArtifact'>,
): As2ObjectKeyResolver {
  return async (ctx, file) => {
    const artifact = await tracking.getArtifact(ctx.tenantId, file.artifactId);
    if (artifact === null) {
      throw new SpurError('NOT_FOUND', 'The outbound file artifact does not exist', {
        details: { artifactId: file.artifactId },
      });
    }
    const key = artifact.blob?.key;
    if (key === undefined) {
      throw new SpurError('CONFIG_INVALID', 'The outbound file artifact has no stored object', {
        details: { artifactId: file.artifactId },
      });
    }
    return key;
  };
}

/**
 * Outbound `as2` (REQ-CH-010): starts a Transfer Family connector transfer of the stored outbound
 * object and returns the transfer id as `remoteId`. No temporary name and no existence check:
 * the connector sends a whole message and the MDN reports the outcome (`handleAs2Event`).
 */
export function createAs2OutboundAdapter(
  options: As2OutboundOptions,
): OutboundChannelAdapter<As2OutboundSettings> {
  const resolve =
    options.resolveObjectKey ??
    (options.tracking === undefined ? undefined : artifactObjectKeyResolver(options.tracking));
  if (resolve === undefined) {
    throw new SpurError('CONFIG_INVALID', 'The as2 channel needs tracking or an object resolver');
  }
  return {
    type: AS2_CHANNEL_TYPE,
    settings: as2OutboundSettingsSchema,
    secretFields: AS2_SECRET_FIELDS,
    supportsRename: false,
    send: logSendRefusals(async (ctx, file, s) => {
      const { signal } = ctx;
      throwIfStopped(signal);
      const startedAt = ctx.clock.now();
      const objectKey = await sendStep(signal, () => resolve(ctx, file));
      const target = parseOutboundKey(objectKey);
      if (target === null || target.tenantId !== ctx.tenantId) {
        // Not logged: the key can carry a file name. MDN events could not find the artifact.
        throw new SpurError('CONFIG_INVALID', 'The outbound object is outside the out/ layout', {
          details: { artifactId: file.artifactId },
        });
      }
      let transferId: string;
      // SPEC-Q-134: Transfer Family names the AS2 payload after the object, not `file.filename`.
      try {
        const hints = {
          tenantId: ctx.tenantId,
          artifactId: file.artifactId,
          filename: file.filename,
          mdnExpected: s.mdnExpected,
        };
        transferId = await sendStep(signal, () =>
          options.transport.startSend(s.connectorId, objectKey, hints, signal),
        );
      } catch (error) {
        throw toChannelError(error);
      }
      ctx.logger.info('channel.as2.send_started', {
        tenantId: ctx.tenantId,
        channelId: ctx.channel.id,
        artifactId: file.artifactId,
        transferId,
      });
      return {
        remoteName: file.filename,
        remoteId: transferId,
        bytes: file.size,
        startedAt,
        completedAt: ctx.clock.now(),
      };
    }),
    async test(s) {
      let info: Awaited<ReturnType<As2Transport['describeConnector']>>;
      try {
        info = await options.transport.describeConnector(s.connectorId);
      } catch (error) {
        throw toChannelError(error);
      }
      if (!info.isAs2) {
        throw new SpurError('CONFIG_INVALID', 'The connector is not an AS2 connector', {
          details: { connectorId: s.connectorId },
        });
      }
      return { ok: true, latencyMs: null, errorCode: null, message: null };
    },
  };
}
