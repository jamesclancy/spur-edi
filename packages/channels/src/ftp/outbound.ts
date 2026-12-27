import { pipeline, Transform } from 'node:stream';
import { logSendRefusals } from '../destination/index.ts';
import { tempName } from '../filename.ts';
import { openSource, sendStep, throwIfStopped } from '../stop.ts';
import type { OutboundChannelAdapter, Secrets, SendReceipt } from '../types.ts';
import {
  type FtpClient,
  type FtpSessionDeps,
  ftpCommand,
  openFtpSession,
  remoteJoin,
  withFtpSession,
  withPasvLog,
} from './session.ts';
import { FTP_SECRET_FIELDS, type FtpsOutboundSettings } from './settings.ts';

const OK = { ok: true, latencyMs: null, errorCode: null, message: null } as const;

/** Outbound settings of either type; `ftp` simply has no TLS fields. */
type OutboundSettings = Omit<FtpsOutboundSettings, 'tlsMode' | 'minTlsVersion'> &
  Partial<Pick<FtpsOutboundSettings, 'tlsMode' | 'minTlsVersion'>>;

/** Longest time the extra session that removes a stopped upload may take. */
const CLEANUP_MS = 400;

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
 * Outbound adapter shared by `ftp` and `ftps` (REQ-CH-001, REQ-ENG-006): on a repeat, skips the
 * send when the final name already exists with the same size; otherwise uploads to a temporary name
 * and renames it with RNFR/RNTO, or writes the final name directly when `supportsRename` is false.
 * When the signal aborts, the session closes at once: its control connection still waits for the
 * reply to STOR, so a short second session removes the partial file.
 */
export function createFtpOutboundAdapter<S extends OutboundSettings>(
  type: 'ftp' | 'ftps',
  settings: OutboundChannelAdapter<S>['settings'],
  deps: FtpSessionDeps,
): OutboundChannelAdapter<S> {
  const removeStopped = async (s: S, secrets: Secrets, path: string): Promise<void> => {
    const limit = AbortSignal.timeout(CLEANUP_MS);
    await withFtpSession(
      s,
      secrets,
      deps,
      (client) => sendStep(limit, () => client.remove(path), { stop: () => client.close() }),
      limit,
    ).catch(() => undefined);
  };
  return {
    type,
    settings,
    secretFields: FTP_SECRET_FIELDS,
    supportsRename: true,
    send: logSendRefusals(async (ctx, file, s, secrets) => {
      const { signal } = ctx;
      throwIfStopped(signal);
      const startedAt = ctx.clock.now();
      const finalPath = remoteJoin(s.outboundPath, file.filename);
      const target = s.supportsRename
        ? remoteJoin(s.outboundPath, tempName(file.filename))
        : finalPath;
      const run = withPasvLog(deps, { channelId: ctx.channel.id, logger: ctx.logger });
      const client = await sendStep(signal, () => openFtpSession(s, secrets, run, signal), {
        discard: (late) => late.close(),
      });
      let started = false;
      const transfer = async (): Promise<SendReceipt> => {
        const sent =
          file.mayHaveSent === true &&
          (await sendStep(signal, () => remoteSize(client, s.outboundPath, file.filename))) ===
            file.size;
        if (sent) {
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
        const source = pipeline(await openSource(signal, file), counter, () => undefined);
        started = true;
        try {
          await sendStep(signal, () => client.uploadFrom(source, target), {
            stop: () => {
              client.close();
              source.destroy();
            },
          });
          if (s.supportsRename) await sendStep(signal, () => client.rename(target, finalPath));
        } catch (error) {
          if (s.supportsRename && !signal.aborted) {
            await client.remove(target).catch(() => undefined);
          }
          throw error;
        }
        return {
          remoteName: file.filename,
          remoteId: finalPath,
          bytes,
          startedAt,
          completedAt: ctx.clock.now(),
        };
      };
      try {
        return await ftpCommand(transfer).finally(() => client.close());
      } catch (error) {
        if (signal.aborted && started) await removeStopped(s, secrets, target);
        throw error;
      }
    }),
    async test(s, secrets, ctx) {
      const run = withPasvLog(deps, ctx);
      await withFtpSession(s, secrets, run, (client) => client.list(s.outboundPath));
      return { ...OK };
    },
  };
}
