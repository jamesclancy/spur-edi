import { PassThrough, type Readable, Writable } from 'node:stream';
import { logPollRefusals } from '../destination/index.ts';
import { isTempName } from '../filename.ts';
import type { InboundChannelAdapter, IncomingFile, Secrets } from '../types.ts';
import {
  type FtpSessionDeps,
  openFtpSession,
  remoteJoin,
  toFtpChannelError,
  withFtpSession,
  withPasvLog,
} from './session.ts';
import { FTP_SECRET_FIELDS, type FtpsInboundSettings } from './settings.ts';

const OK = { ok: true, latencyMs: null, errorCode: null, message: null } as const;

/** Inbound settings of either type; `ftp` simply has no TLS fields. */
type InboundSettings = Omit<FtpsInboundSettings, 'tlsMode' | 'minTlsVersion'> &
  Partial<Pick<FtpsInboundSettings, 'tlsMode' | 'minTlsVersion'>>;

/**
 * Streams one remote file over its own session, so `pollChannel` can download several at once.
 * The stream ends only after the server confirms the transfer (226); a failed transfer destroys
 * it with a catalogue error, so the sink never stores a truncated file.
 */
async function download(
  s: InboundSettings,
  secrets: Secrets,
  deps: FtpSessionDeps,
  path: string,
): Promise<Readable> {
  const client = await openFtpSession(s, secrets, deps);
  let open = true;
  const close = (): void => {
    if (open) client.close();
    open = false;
  };
  const out = new PassThrough();
  const relay = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (out.destroyed) callback(new Error('Download consumer closed'));
      else if (out.write(chunk)) callback();
      else out.once('drain', () => callback());
    },
    // Do not end `out` here: the server may still report the transfer as failed.
    final(callback) {
      callback();
    },
  });
  out.once('close', close);
  client.downloadTo(relay, path).then(
    () => {
      close();
      out.end();
    },
    (error: unknown) => {
      close();
      out.destroy(toFtpChannelError(error));
    },
  );
  return out;
}

/**
 * Inbound adapter shared by `ftp` and `ftps` (REQ-CH-002): one session lists the inbound
 * folder, leaving out names made by `tempName` (uploads still in progress, WP-415); each file
 * downloads over its own session; post-actions run in `afterStore`, which `pollChannel` calls
 * only after the sink has stored the file.
 */
export function createFtpInboundAdapter<S extends InboundSettings>(
  type: 'ftp' | 'ftps',
  settings: InboundChannelAdapter<S>['settings'],
  deps: FtpSessionDeps,
): InboundChannelAdapter<S> {
  return {
    type,
    settings,
    secretFields: FTP_SECRET_FIELDS,
    poll: logPollRefusals(async function* (ctx, s, secrets) {
      const run = withPasvLog(deps, { channelId: ctx.channel.id, logger: ctx.logger });
      const entries = await withFtpSession(s, secrets, run, (client) => client.list(s.inboundPath));
      for (const entry of entries) {
        if (!entry.isFile || isTempName(entry.name)) continue;
        const remoteId = remoteJoin(s.inboundPath, entry.name);
        const file: IncomingFile = {
          remoteId,
          name: entry.name,
          size: entry.size,
          ...(entry.modifiedAt === undefined ? {} : { modifiedAt: entry.modifiedAt }),
          open: () => download(s, secrets, run, remoteId),
        };
        yield file;
      }
    }),
    async afterStore(file, s, secrets) {
      if (s.postAction === 'leave') return;
      await withFtpSession(s, secrets, deps, async (client) => {
        if (s.postAction === 'delete') await client.remove(file.remoteId);
        else if (s.moveTo !== undefined) {
          await client.rename(file.remoteId, remoteJoin(s.moveTo, file.name));
        }
      });
    },
    async test(s, secrets, ctx) {
      const run = withPasvLog(deps, ctx);
      await withFtpSession(s, secrets, run, (client) => client.list(s.inboundPath));
      return { ...OK };
    },
  };
}
