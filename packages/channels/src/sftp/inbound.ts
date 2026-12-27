import {
  connectEach,
  connectTargets,
  type DestinationOptions,
  logPollRefusals,
  withDestinationHost,
} from '../destination/index.ts';
import { isTempName } from '../filename.ts';
import type { InboundChannelAdapter, IncomingFile } from '../types.ts';
import { connectSftp, createSessionHolder, type SftpConnect } from './client.ts';
import { remoteJoin } from './paths.ts';
import {
  SFTP_SECRET_FIELDS,
  type SftpInboundSettings,
  sftpInboundSettingsSchema,
} from './settings.ts';

export interface SftpAdapterOptions extends DestinationOptions {
  /**
   * Opens a connection; tests replace it. Default: `connectSftp`. It is given the address that
   * passed the destination policy as `host`, never the configured name (REQ-SEC-012).
   */
  connect?: SftpConnect;
  /** How long a poll's shared connection stays open with nothing using it. Default 2 s. */
  idleCloseMs?: number;
}

export const DEFAULT_IDLE_CLOSE_MS = 2_000;

/**
 * `connect` behind the destination policy (REQ-SEC-012, CR-038): every connection (poll,
 * post-action, send, test) resolves the host and checks each address first, then connects to
 * the checked addresses in order, moving on only when one refuses the connection or cannot be
 * reached, within the connect timeout (WP-414). Host key pinning is unchanged: it does not
 * depend on the name.
 */
export function checkedSftpConnect(
  options: Pick<SftpAdapterOptions, 'destinations' | 'resolve' | 'connect'>,
): SftpConnect {
  const connect = options.connect ?? connectSftp;
  return async (s, secrets, signal) => {
    const targets = await connectTargets(options, s.host);
    return connectEach(
      targets,
      s.connectTimeoutMs,
      (target, connectTimeoutMs) =>
        connect({ ...s, host: target.host, connectTimeoutMs }, secrets, signal),
      signal === undefined ? {} : { signal },
    );
  };
}

const OK = { ok: true, latencyMs: null, errorCode: null, message: null } as const;

/**
 * Inbound `sftp` (section 11, REQ-CH-002): lists the inbound folder (not recursive) and yields
 * its regular files with a lazy download stream. Names made by `tempName` are uploads still
 * in progress and are left out (WP-415), so no stability check, receive or post-action sees
 * them. The listing, downloads and post-actions of one poll share one connection (see
 * `createSessionHolder`).
 */
export function createSftpInboundAdapter(
  options: SftpAdapterOptions,
): InboundChannelAdapter<SftpInboundSettings> {
  const connect = checkedSftpConnect(options);
  const idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
  // The poll's connection, found again by `afterStore` from the file it listed.
  const holders = new WeakMap<IncomingFile, ReturnType<typeof createSessionHolder>>();

  return {
    type: 'sftp',
    settings: withDestinationHost(sftpInboundSettingsSchema, options.destinations),
    secretFields: SFTP_SECRET_FIELDS,
    poll: logPollRefusals(async function* (_ctx, s, secrets) {
      const holder = createSessionHolder(() => connect(s, secrets), idleCloseMs);
      const entries = await holder.use((session) => session.list(s.inboundPath));
      for (const entry of entries) {
        if (entry.type !== 'file' || isTempName(entry.name)) continue;
        const remoteId = remoteJoin(s.inboundPath, entry.name);
        const file: IncomingFile = {
          remoteId,
          name: entry.name,
          size: entry.size,
          modifiedAt: entry.modifiedAt,
          open: () => holder.read(remoteId),
        };
        holders.set(file, holder);
        yield file;
      }
    }),
    async afterStore(file, s, secrets) {
      if (s.postAction === 'leave') return;
      const holder = holders.get(file) ?? createSessionHolder(() => connect(s, secrets), 0);
      await holder.use(async (session) => {
        if (s.postAction === 'delete') await session.delete(file.remoteId);
        else if (s.moveTo !== undefined) {
          await session.rename(file.remoteId, remoteJoin(s.moveTo, file.name), true);
        }
      });
    },
    async test(s, secrets) {
      const session = await connect(s, secrets);
      try {
        await session.list(s.inboundPath);
      } finally {
        await session.end();
      }
      return { ...OK };
    },
  };
}
