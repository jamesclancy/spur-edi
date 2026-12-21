import { tempName } from '../filename.ts';
import type { OutboundChannelAdapter } from '../types.ts';
import { connectSftp } from './client.ts';
import type { SftpAdapterOptions } from './inbound.ts';
import { remoteJoin } from './paths.ts';
import {
  SFTP_SECRET_FIELDS,
  type SftpOutboundSettings,
  sftpOutboundSettingsSchema,
} from './settings.ts';

const OK = { ok: true, latencyMs: null, errorCode: null, message: null } as const;

/**
 * Outbound `sftp` (REQ-CH-001, REQ-ENG-006): uploads to a temporary name in the target folder
 * and renames it to the final name. When the final name already exists with the same size,
 * nothing is written and the receipt says `alreadyPresent`. One connection per send.
 */
export function createSftpOutboundAdapter(
  options: Pick<SftpAdapterOptions, 'connect'> = {},
): OutboundChannelAdapter<SftpOutboundSettings> {
  const connect = options.connect ?? connectSftp;
  return {
    type: 'sftp',
    settings: sftpOutboundSettingsSchema,
    secretFields: SFTP_SECRET_FIELDS,
    supportsRename: true,
    async send(ctx, file, s, secrets) {
      const startedAt = ctx.clock.now();
      const finalPath = remoteJoin(s.outboundPath, file.filename);
      const session = await connect(s, secrets);
      try {
        const existing = await session.stat(finalPath);
        if (existing !== undefined && existing.size === file.size) {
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
        if (s.supportsRename) {
          const temporary = remoteJoin(s.outboundPath, tempName(file.filename));
          await session.write(temporary, await file.open());
          await session.rename(temporary, finalPath, existing !== undefined);
        } else {
          await session.write(finalPath, await file.open());
        }
        return {
          remoteName: file.filename,
          remoteId: finalPath,
          bytes: file.size,
          startedAt,
          completedAt: ctx.clock.now(),
        };
      } finally {
        await session.end();
      }
    },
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
