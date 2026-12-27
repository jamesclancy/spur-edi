import { logSendRefusals, withDestinationHost } from '../destination/index.ts';
import { tempName } from '../filename.ts';
import { openSource, sendStep, throwIfStopped, tidyStep } from '../stop.ts';
import type { OutboundChannelAdapter } from '../types.ts';
import { checkedSftpConnect, type SftpAdapterOptions } from './inbound.ts';
import { remoteJoin } from './paths.ts';
import {
  SFTP_SECRET_FIELDS,
  type SftpOutboundSettings,
  sftpOutboundSettingsSchema,
} from './settings.ts';

const OK = { ok: true, latencyMs: null, errorCode: null, message: null } as const;

/**
 * Outbound `sftp` (REQ-CH-001, REQ-ENG-006): uploads to a temporary name in the target folder
 * and renames it to the final name. On a repeat, when the final name exists with the same size,
 * nothing is written and the receipt says `alreadyPresent`. One connection per send. When the
 * signal aborts, the partial file is removed over the same connection before it closes.
 */
export function createSftpOutboundAdapter(
  options: Pick<SftpAdapterOptions, 'destinations' | 'resolve' | 'connect'>,
): OutboundChannelAdapter<SftpOutboundSettings> {
  const connect = checkedSftpConnect(options);
  return {
    type: 'sftp',
    settings: withDestinationHost(sftpOutboundSettingsSchema, options.destinations),
    secretFields: SFTP_SECRET_FIELDS,
    supportsRename: true,
    send: logSendRefusals(async (ctx, file, s, secrets) => {
      const { signal } = ctx;
      throwIfStopped(signal);
      const startedAt = ctx.clock.now();
      const finalPath = remoteJoin(s.outboundPath, file.filename);
      const session = await connect(s, secrets, signal);
      let partial: string | undefined;
      try {
        const existing = await sendStep(signal, () => session.stat(finalPath));
        if (file.mayHaveSent === true && existing?.size === file.size) {
          ctx.logger.info('channel.send.already_present', {
            channelId: ctx.channel.id,
            artifactId: file.artifactId,
          });
          return {
            remoteName: file.filename,
            remoteId: finalPath,
            bytes: 0,
            startedAt,
            completedAt: ctx.clock.now(),
            alreadyPresent: true,
          };
        }
        const target = s.supportsRename
          ? remoteJoin(s.outboundPath, tempName(file.filename))
          : finalPath;
        const source = await openSource(signal, file);
        partial = target;
        await sendStep(signal, () => session.write(target, source, signal));
        if (s.supportsRename) {
          await sendStep(signal, () => session.rename(target, finalPath, existing !== undefined));
        }
        return {
          remoteName: file.filename,
          remoteId: finalPath,
          bytes: file.size,
          startedAt,
          completedAt: ctx.clock.now(),
        };
      } catch (error) {
        const path = partial;
        if (signal.aborted && path !== undefined) {
          await tidyStep(signal, () => session.delete(path));
        }
        throw error;
      } finally {
        await session.end(signal);
      }
    }),
    async test(s, secrets) {
      const session = await connect(s, secrets);
      try {
        await session.list(s.outboundPath);
      } finally {
        await session.end();
      }
      return { ...OK };
    },
  };
}
