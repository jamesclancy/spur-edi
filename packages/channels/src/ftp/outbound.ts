import { pipeline, Transform } from 'node:stream';
import { tempName } from '../filename.ts';
import type { OutboundChannelAdapter } from '../types.ts';
import { type FtpClient, type FtpClientFactory, remoteJoin, withFtpSession } from './session.ts';
import { FTP_SECRET_FIELDS, type FtpsOutboundSettings } from './settings.ts';

const OK = { ok: true, latencyMs: null, errorCode: null, message: null } as const;

/** Outbound settings of either type; `ftp` simply has no TLS fields. */
type OutboundSettings = Omit<FtpsOutboundSettings, 'tlsMode' | 'minTlsVersion'> &
  Partial<Pick<FtpsOutboundSettings, 'tlsMode' | 'minTlsVersion'>>;

/** FTP replies meaning "no such file" for SIZE, and "SIZE not supported or not allowed". */
const FILE_UNAVAILABLE = 550;
const SIZE_UNSUPPORTED = new Set([500, 501, 502, 504]);

const replyCode = (error: unknown): number | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : undefined;
};

/**
 * Size of an existing remote file, or undefined when there is none. Uses `SIZE`; when the
 * server does not offer it, falls back to listing the folder.
 */
async function remoteSize(
  client: FtpClient,
  folder: string,
  name: string,
): Promise<number | undefined> {
  try {
    return await client.size(remoteJoin(folder, name));
  } catch (error) {
    const code = replyCode(error);
    if (code === FILE_UNAVAILABLE) return undefined;
    if (code === undefined || !SIZE_UNSUPPORTED.has(code)) throw error;
  }
  const entry = (await client.list(folder)).find((e) => e.isFile && e.name === name);
  return entry?.size;
}

/**
 * Outbound adapter shared by `ftp` and `ftps` (REQ-CH-001, REQ-ENG-006): skips the send when
 * the final name already exists with the same size; otherwise uploads to a temporary name and
 * renames it with RNFR/RNTO, or writes the final name directly when `supportsRename` is false.
 */
export function createFtpOutboundAdapter<S extends OutboundSettings>(
  type: 'ftp' | 'ftps',
  settings: OutboundChannelAdapter<S>['settings'],
  factory: FtpClientFactory,
): OutboundChannelAdapter<S> {
  return {
    type,
    settings,
    secretFields: FTP_SECRET_FIELDS,
    supportsRename: true,
    async send(ctx, file, s, secrets) {
      const startedAt = ctx.clock.now();
      const finalPath = remoteJoin(s.outboundPath, file.filename);
      return withFtpSession(s, secrets, factory, async (client) => {
        const existing = await remoteSize(client, s.outboundPath, file.filename);
        if (existing === file.size) {
          ctx.logger.info('channel.send.already_present', {
            tenantId: ctx.tenantId,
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
        let bytes = 0;
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            callback(null, chunk);
          },
        });
        // Errors of the source stream reach the upload through the pipeline.
        const source = pipeline(await file.open(), counter, () => undefined);
        if (s.supportsRename) {
          const temporary = remoteJoin(s.outboundPath, tempName(file.filename));
          try {
            await client.uploadFrom(source, temporary);
            await client.rename(temporary, finalPath);
          } catch (error) {
            await client.remove(temporary).catch(() => undefined);
            throw error;
          }
        } else await client.uploadFrom(source, finalPath);
        return {
          remoteName: file.filename,
          remoteId: finalPath,
          bytes,
          startedAt,
          completedAt: ctx.clock.now(),
        };
      });
    },
    async test(s, secrets) {
      await withFtpSession(s, secrets, factory, (client) => client.list(s.outboundPath));
      return { ...OK };
    },
  };
}
