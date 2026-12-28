import { Readable, Writable } from 'node:stream';
import { type ConnectionOptions, checkServerIdentity, type PeerCertificate } from 'node:tls';
import { type AccessOptions, Client } from 'basic-ftp';
import { z } from 'zod';
import { type OutboundFile, SetupError } from '../../target.ts';
import {
  guardDriver,
  locationOf,
  notEmpty,
  relocated,
  remoteClaimKey,
  remoteJoin,
  serial,
  type TwinCallBounds,
  type TwinChannel,
  type TwinDriver,
  type TwinSecrets,
  tempNameOf,
  twinError,
  twinSettings,
  visibleFiles,
} from './driver.ts';

/** The part of basic-ftp's `Client` the driver uses; unit tests pass an in-memory stand-in. */
export interface FtpTwinClient {
  /** Connects (TLS first for implicit, `AUTH TLS` for explicit), logs in, binary mode. */
  access(options: AccessOptions): Promise<unknown>;
  pwd(): Promise<string>;
  cd(path: string): Promise<unknown>;
  ensureDir(path: string): Promise<void>;
  list(path: string): Promise<{ name: string; readonly isFile: boolean }[]>;
  uploadFrom(source: Readable, path: string): Promise<unknown>;
  downloadTo(destination: Writable, path: string): Promise<unknown>;
  rename(from: string, to: string): Promise<unknown>;
  remove(path: string): Promise<unknown>;
  /** Removes a folder and everything in it, back in the folder it started in (WP-314g). */
  removeDir(path: string): Promise<unknown>;
  close(): void;
}

export type FtpTwinClientFactory = (timeoutMs: number) => FtpTwinClient;

/** Real clients: basic-ftp, which opens data connections in passive mode only. */
export const basicFtpClientFactory: FtpTwinClientFactory = (timeoutMs) => new Client(timeoutMs);

const settingsSchema = z.looseObject({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65_535).optional(),
  username: z.string().min(1),
  inboundPath: z.string().min(1).optional(),
  outboundPath: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().default(30_000),
  tlsMode: z.enum(['explicit', 'implicit']).optional(),
  minTlsVersion: z.enum(['TLSv1.2', 'TLSv1.3']).default('TLSv1.2'),
  caCertificate: z.string().min(1).optional(),
  certificateFingerprints: z.array(z.string()).optional(),
});
type FtpSettings = z.infer<typeof settingsSchema> & { location: string; port: number };

/** Error code of a certificate that passed validation but matches no pinned fingerprint. */
const PIN_MISMATCH = 'ERR_HOLDOUT_CERT_PIN_MISMATCH';
const CERTIFICATE_CODE = /CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_|ISSUER/;

const normalizeFingerprint = (f: string): string => f.replaceAll(':', '').toLowerCase();

/**
 * TLS options for `ftps`: the chain checked against the system roots or the channel's
 * `caCertificate`, the host name checked, then the leaf against `certificateFingerprints` when
 * set (REQ-CH-006). basic-ftp reuses them for every data connection.
 */
export function twinTlsOptions(s: FtpSettings): ConnectionOptions {
  const pins = s.certificateFingerprints?.map(normalizeFingerprint);
  return {
    host: s.host,
    rejectUnauthorized: true,
    minVersion: s.minTlsVersion,
    ...(s.caCertificate === undefined ? {} : { ca: s.caCertificate }),
    checkServerIdentity(hostname: string, cert: PeerCertificate): Error | undefined {
      const error = checkServerIdentity(hostname, cert);
      if (error !== undefined) return error;
      if (pins === undefined || pins.includes(normalizeFingerprint(cert.fingerprint256))) {
        return undefined;
      }
      return Object.assign(new Error('Certificate fingerprint matches no pin'), {
        code: PIN_MISMATCH,
      });
    },
  };
}

/** A failure while opening a session, as a message that names no host, path or secret. */
function connectFailure(channel: TwinChannel, error: unknown): SetupError {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === 530) return twinError(channel, 'twin refused the login');
  if (typeof code === 'string' && (code === PIN_MISMATCH || CERTIFICATE_CODE.test(code))) {
    return twinError(channel, 'twin certificate does not match');
  }
  return twinError(channel, `the ${channel.type} twin could not be reached`);
}

interface Connection {
  client: FtpTwinClient;
  run: <T>(task: () => Promise<T>) => Promise<T>;
}

/**
 * The `ftp` and `ftps` twin (WP-314b): the channel's own server in passive mode, logged in as the
 * channel's user with the manifest's password; `ftps` in the channel's TLS mode with its CA
 * certificate or fingerprints. One connection per channel for the session, one command at a time,
 * reopened after a failure.
 */
export function createFtpDriver(
  factory: FtpTwinClientFactory = basicFtpClientFactory,
  bounds: TwinCallBounds = {},
): TwinDriver {
  const open = new Map<string, Promise<Connection>>();

  const settingsOf = (channel: TwinChannel): FtpSettings => {
    const s = twinSettings(channel, settingsSchema);
    const tls = channel.type === 'ftps';
    if (tls && s.tlsMode === undefined) {
      throw twinError(channel, `the ${channel.type} twin settings are invalid`);
    }
    const tlsMode = tls ? s.tlsMode : undefined;
    return {
      ...s,
      tlsMode,
      port: s.port ?? (tlsMode === 'implicit' ? 990 : 21),
      location: locationOf(channel, s),
    };
  };

  async function connect(channel: TwinChannel, s: FtpSettings, secrets: TwinSecrets) {
    const password = secrets.password;
    if (password === undefined) throw twinError(channel, 'the manifest has no secret for the twin');
    const client = factory(s.timeoutMs);
    try {
      await client.access({
        host: s.host,
        port: s.port,
        user: s.username,
        password,
        secure: s.tlsMode === 'implicit' ? 'implicit' : s.tlsMode === 'explicit',
        ...(s.tlsMode === undefined ? {} : { secureOptions: twinTlsOptions(s) }),
      });
    } catch (error) {
      client.close();
      throw connectFailure(channel, error);
    }
    return { client, run: serial() };
  }

  async function step<T>(
    channel: TwinChannel,
    secrets: TwinSecrets,
    what: string,
    work: (client: FtpTwinClient, s: FtpSettings) => Promise<T>,
  ): Promise<T> {
    const s = settingsOf(channel);
    let opening = open.get(channel.code);
    if (opening === undefined) {
      opening = connect(channel, s, secrets);
      open.set(channel.code, opening);
    }
    let connection: Connection;
    try {
      connection = await opening;
    } catch (error) {
      open.delete(channel.code);
      throw error;
    }
    try {
      return await connection.run(() => work(connection.client, s));
    } catch (error) {
      if (error instanceof SetupError) throw error;
      open.delete(channel.code);
      connection.client.close();
      throw twinError(channel, `the ${channel.type} twin failed to ${what}`);
    }
  }

  const names = async (client: FtpTwinClient, location: string) =>
    visibleFiles(await client.list(location));

  const driver: TwinDriver = {
    needsSecret: true,
    claimKey(channel) {
      const s = settingsOf(channel);
      // `ftp` and `ftps` on one server share its folders.
      return remoteClaimKey('ftp', s.host, s.port, s.username, s.location);
    },
    prepare: (channel, secrets) =>
      step(channel, secrets, 'prepare the location', async (client, s) => {
        // SPEC-Q-395 point 1: ensureDir creates what is missing and enters it; go back so paths
        // keep their base.
        const home = await client.pwd();
        await client.ensureDir(s.location);
        await client.cd(home);
        if ((await names(client, s.location)).length > 0) throw notEmpty(channel);
      }),
    drop: (channel, secrets, name, bytes) =>
      step(channel, secrets, 'upload', async (client, s) => {
        const temp = remoteJoin(s.location, tempNameOf(name));
        await client.uploadFrom(Readable.from([Buffer.from(bytes)]), temp);
        await client.rename(temp, remoteJoin(s.location, name));
      }),
    list: (channel, secrets) =>
      step(channel, secrets, 'list', async (client, s): Promise<OutboundFile[]> => {
        const files: OutboundFile[] = [];
        for (const name of await names(client, s.location)) {
          const chunks: Buffer[] = [];
          const sink = new Writable({
            write(chunk: Buffer, _encoding, done) {
              chunks.push(chunk);
              done();
            },
          });
          await client.downloadTo(sink, remoteJoin(s.location, name));
          files.push({ name, bytes: Buffer.concat(chunks) });
        }
        return files;
      }),
    clean: (channel, secrets) =>
      step(channel, secrets, 'clean', async (client, s) => {
        for (const name of await names(client, s.location)) {
          await client.remove(remoteJoin(s.location, name)).catch(() => {});
        }
      }),
    listFolder: (channel, secrets, folder) =>
      step(channel, secrets, 'list a folder', (client, s) =>
        // A folder that is not there (550) holds no files.
        names(client, folder ?? s.location).catch((error: unknown) => {
          if ((error as { code?: unknown } | undefined)?.code !== 550) throw error;
          return [];
        }),
      ),
    folders: {
      at: (channel, folder) =>
        relocated(channel, channel.direction === 'in' ? 'inboundPath' : 'outboundPath', folder),
      exists: (channel, secrets, folder) =>
        step(channel, secrets, 'check a prepared folder', async (client) => {
          // Entering it answers 550 when it is not there; go back so paths keep their base.
          const home = await client.pwd();
          const found = await client.cd(folder).then(
            () => true,
            (error: unknown) => {
              if ((error as { code?: unknown } | undefined)?.code !== 550) throw error;
              return false;
            },
          );
          if (found) await client.cd(home);
          return found;
        }),
      remove: (channel, secrets, folder) =>
        step(channel, secrets, 'remove a prepared folder', async (client) => {
          // A folder that is gone already is refused with 550: nothing to remove.
          await client.removeDir(folder).catch((error: unknown) => {
            if ((error as { code?: unknown } | undefined)?.code !== 550) throw error;
          });
        }),
    },
    tokens(channel) {
      const s = settingsOf(channel);
      return { host: s.host, port: s.port };
    },
    async close() {
      const connections = [...open.values()];
      open.clear();
      // WP-608j: `close()` rejects the task in flight; a connect still pending is closed when it
      // ends, while `guardDriver` bounds the wait.
      await Promise.all(connections.map((o) => o.then((c) => c.client.close()).catch(() => {})));
    },
  };
  return guardDriver(driver, bounds);
}
