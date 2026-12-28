import { createHash } from 'node:crypto';
import SftpClient from 'ssh2-sftp-client';
import { z } from 'zod';
import { type OutboundFile, SetupError } from '../../target.ts';
import {
  guardDriver,
  locationOf,
  notEmpty,
  relocated,
  remoteClaimKey,
  remoteJoin,
  settleWithin,
  TWIN_CLOSE_MS,
  type TwinCallBounds,
  type TwinChannel,
  type TwinDriver,
  type TwinSecrets,
  tempNameOf,
  twinError,
  twinSettings,
  visibleFiles,
} from './driver.ts';

/** What the driver passes to `connect`; secrets go only here. */
export interface SftpTwinConnectOptions {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  readyTimeout: number;
  tryKeyboard: boolean;
  /** Called with the raw host key during the key exchange, before any credential is sent. */
  hostVerifier: (key: Buffer) => boolean;
}

/** The part of `ssh2-sftp-client` the driver uses; unit tests pass an in-memory stand-in. */
export interface SftpTwinClient {
  connect(options: SftpTwinConnectOptions): Promise<unknown>;
  exists(path: string): Promise<false | string>;
  mkdir(path: string, recursive: boolean): Promise<unknown>;
  list(path: string): Promise<{ name: string; type: string }[]>;
  put(input: Buffer, path: string): Promise<unknown>;
  rename(from: string, to: string): Promise<unknown>;
  get(path: string): Promise<Buffer | unknown>;
  delete(path: string): Promise<unknown>;
  /** Removes a folder; with `recursive`, everything in it too (WP-314g prepared folders). */
  rmdir(path: string, recursive: boolean): Promise<unknown>;
  end(): Promise<unknown>;
  /**
   * Ends the connection at once (WP-608j): `ssh2-sftp-client` ignores the end and close events
   * after `end()`, so an operation in flight could otherwise stay pending for ever.
   */
  destroy?(): void;
}

export type SftpTwinClientFactory = () => SftpTwinClient;

/** A real client; library errors after connect surface through the pending operation. */
export const ssh2SftpClientFactory: SftpTwinClientFactory = () => {
  const client = new SftpClient('spur-holdout', { error: () => {} });
  return Object.assign(client, { destroy: () => client.client.destroy() });
};

const settingsSchema = z.looseObject({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65_535).default(22),
  username: z.string().min(1),
  hostKeys: z.array(z.string()).default([]),
  inboundPath: z.string().min(1).optional(),
  outboundPath: z.string().min(1).optional(),
  connectTimeoutMs: z.number().int().positive().default(20_000),
});
type SftpSettings = z.infer<typeof settingsSchema>;

/** Unpadded base64 SHA-256 of a raw host key, as `ssh-keygen -l` prints it after `SHA256:`. */
export const hostKeyFingerprint = (key: Buffer): string =>
  createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

const normalizePin = (pin: string): string =>
  pin
    .trim()
    .replace(/^SHA256:/, '')
    .replace(/=+$/, '');

const AUTH_FAILED = /authentication methods failed|authentication failed/i;

/**
 * The `sftp` twin (WP-314b): the channel's own server, logged in as the channel's user with the
 * manifest's secret. The host key is checked against the channel's `hostKeys` during the key
 * exchange; without a pin, or with a key outside the pins, no credential is sent (REQ-CH-006).
 * One connection per channel is kept for the session and reopened after a failure.
 */
export function createSftpDriver(
  factory: SftpTwinClientFactory = ssh2SftpClientFactory,
  bounds: TwinCallBounds = {},
): TwinDriver {
  const open = new Map<string, Promise<SftpTwinClient>>();
  /** WP-608j: `end()` for at most half the close bound, then the connection is destroyed. */
  const endMs = Math.min(2_000, (bounds.closeMs ?? TWIN_CLOSE_MS) / 2);
  const retire = async (opening: Promise<SftpTwinClient>): Promise<void> => {
    const client = await opening.catch(() => undefined);
    if (client === undefined) return;
    await settleWithin(client.end(), endMs);
    try {
      client.destroy?.();
    } catch {
      // Already gone.
    }
  };

  const settingsOf = (channel: TwinChannel): SftpSettings & { location: string } => {
    const s = twinSettings(channel, settingsSchema);
    return { ...s, location: locationOf(channel, s) };
  };

  async function connect(channel: TwinChannel, s: SftpSettings, secrets: TwinSecrets) {
    const pins = s.hostKeys.map(normalizePin).filter((p) => p !== '');
    if (pins.length === 0) throw twinError(channel, 'the twin host key is not pinned');
    const { password, privateKey, passphrase } = secrets;
    if (password === undefined && privateKey === undefined) {
      throw twinError(channel, 'the manifest has no secret for the twin');
    }
    const client = factory();
    let refused = false;
    try {
      await client.connect({
        host: s.host,
        port: s.port,
        username: s.username,
        ...(password === undefined ? {} : { password }),
        ...(privateKey === undefined ? {} : { privateKey }),
        ...(passphrase === undefined ? {} : { passphrase }),
        readyTimeout: s.connectTimeoutMs,
        tryKeyboard: false,
        hostVerifier: (key) => {
          if (pins.includes(hostKeyFingerprint(key))) return true;
          refused = true;
          return false;
        },
      });
    } catch (error) {
      await client.end().catch(() => {});
      if (refused) throw twinError(channel, 'twin host key does not match');
      if (error instanceof Error && AUTH_FAILED.test(error.message)) {
        throw twinError(channel, 'twin refused the login');
      }
      throw twinError(channel, 'the sftp twin could not be reached');
    }
    return client;
  }

  /** Runs one step on the channel's connection; a failure closes it and names the step only. */
  async function step<T>(
    channel: TwinChannel,
    secrets: TwinSecrets,
    what: string,
    work: (client: SftpTwinClient, s: SftpSettings & { location: string }) => Promise<T>,
  ): Promise<T> {
    const s = settingsOf(channel);
    let opening = open.get(channel.code);
    if (opening === undefined) {
      opening = connect(channel, s, secrets);
      open.set(channel.code, opening);
    }
    let client: SftpTwinClient;
    try {
      client = await opening;
    } catch (error) {
      open.delete(channel.code);
      throw error;
    }
    try {
      return await work(client, s);
    } catch (error) {
      if (error instanceof SetupError) throw error;
      if (open.get(channel.code) === opening) open.delete(channel.code);
      void retire(opening);
      throw twinError(channel, `the sftp twin failed to ${what}`);
    }
  }

  const names = async (client: SftpTwinClient, location: string) =>
    visibleFiles(
      (await client.list(location)).map((e) => ({ name: e.name, isFile: e.type === '-' })),
    );

  const driver: TwinDriver = {
    needsSecret: true,
    claimKey(channel) {
      const s = settingsOf(channel);
      return remoteClaimKey('sftp', s.host, s.port, s.username, s.location);
    },
    prepare: (channel, secrets) =>
      step(channel, secrets, 'prepare the location', async (client, s) => {
        // SPEC-Q-395 point 1: a missing location is created, as the localdir twin does.
        const found = await client.exists(s.location);
        if (found === false) await client.mkdir(s.location, true);
        else if (found !== 'd') throw twinError(channel, 'the twin location is not a folder');
        if ((await names(client, s.location)).length > 0) throw notEmpty(channel);
      }),
    drop: (channel, secrets, name, bytes) =>
      step(channel, secrets, 'upload', async (client, s) => {
        const temp = remoteJoin(s.location, tempNameOf(name));
        await client.put(Buffer.from(bytes), temp);
        await client.rename(temp, remoteJoin(s.location, name));
      }),
    list: (channel, secrets) =>
      step(channel, secrets, 'list', async (client, s): Promise<OutboundFile[]> => {
        const files: OutboundFile[] = [];
        for (const name of await names(client, s.location)) {
          const data = await client.get(remoteJoin(s.location, name));
          // An empty file comes back as no data.
          files.push({ name, bytes: Buffer.isBuffer(data) ? data : Buffer.alloc(0) });
        }
        return files;
      }),
    clean: (channel, secrets) =>
      step(channel, secrets, 'clean', async (client, s) => {
        for (const name of await names(client, s.location)) {
          await client.delete(remoteJoin(s.location, name)).catch(() => {});
        }
      }),
    listFolder: (channel, secrets, folder) =>
      step(channel, secrets, 'list a folder', async (client, s) => {
        const at = folder ?? s.location;
        if ((await client.exists(at)) !== 'd') return [];
        return names(client, at);
      }),
    folders: {
      at: (channel, folder) =>
        relocated(channel, channel.direction === 'in' ? 'inboundPath' : 'outboundPath', folder),
      exists: (channel, secrets, folder) =>
        step(channel, secrets, 'check a prepared folder', async (client) => {
          return (await client.exists(folder)) !== false;
        }),
      remove: (channel, secrets, folder) =>
        step(channel, secrets, 'remove a prepared folder', async (client) => {
          if ((await client.exists(folder)) === 'd') await client.rmdir(folder, true);
        }),
    },
    tokens(channel) {
      const s = twinSettings(channel, settingsSchema);
      return { host: s.host, port: s.port };
    },
    async close() {
      const clients = [...open.values()];
      open.clear();
      await Promise.all(clients.map(retire));
    },
  };
  return guardDriver(driver, {
    ...bounds,
    // A connection a call timed out on is not used again.
    onTimeout: (channel) => {
      const opening = open.get(channel.code);
      if (opening === undefined) return;
      open.delete(channel.code);
      void retire(opening);
    },
  });
}
