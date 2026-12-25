import { createServer, type Server as NetServer } from 'node:net';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import ssh2 from 'ssh2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChannelRegistry } from '../src/registry.ts';
import { connectSftp, hostKeyFingerprint, registerSftpChannel } from '../src/sftp/index.ts';
import { testChannel } from '../src/test-connection.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { captureLogger, OFF } from './helpers.ts';
import { ed25519KeyPair } from './ssh-keys.ts';

// The real ssh2 client against an in-process ssh2 server on a random port: shows that the
// host key check happens before any authentication request reaches the server (REQ-CH-006)
// and how connect failures map (REQ-CH-005), without Docker. The atmoz/sftp twin runs the
// same checks in sftp.int.test.ts.

const { Server, utils } = ssh2;
const PASSWORD = 'in-process-secret-password';
const hostKey = ed25519KeyPair();
const clientKey = ed25519KeyPair();
const strangerKey = ed25519KeyPair();
const parsedHost = utils.parseKey(hostKey.public);
if (parsedHost instanceof Error) throw parsedHost;
const HOST_FINGERPRINT = hostKeyFingerprint(parsedHost.getPublicSSH());
const parsedClient = utils.parseKey(clientKey.public);
if (parsedClient instanceof Error) throw parsedClient;
const authorised = parsedClient.getPublicSSH();
const OTHER_PIN = `SHA256:${Buffer.alloc(32, 9).toString('base64').replace(/=+$/, '')}`;

const authAttempts: string[] = [];
let server: InstanceType<typeof Server>;
let port = 0;
let silent: NetServer;
let silentPort = 0;

const openSockets = new Set<import('node:net').Socket>();
beforeAll(async () => {
  // Accepts TCP and never speaks SSH: the handshake times out.
  silent = createServer((socket) => socket.resume());
  const { STATUS_CODE } = utils.sftp;
  server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      authAttempts.push(ctx.method);
      if (ctx.method === 'password' && ctx.password === PASSWORD) return ctx.accept();
      if (ctx.method === 'publickey' && ctx.key.data.equals(authorised)) return ctx.accept();
      ctx.reject(['password', 'publickey']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        accept().on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          let listed = false;
          sftp.on('OPENDIR', (id) => sftp.handle(id, Buffer.from('dir')));
          sftp.on('READDIR', (id) => {
            if (listed) return sftp.status(id, STATUS_CODE.EOF);
            listed = true;
            sftp.name(id, [
              {
                filename: 'a.edi',
                longname: '-rw-r--r-- 1 u g 3 Jan 1 00:00 a.edi',
                attrs: { mode: 0o100644, uid: 0, gid: 0, size: 3, atime: 0, mtime: 0 },
              },
            ]);
          });
          sftp.on('CLOSE', (id) => sftp.status(id, STATUS_CODE.OK));
        });
      });
    });
  });
  // ssh2's Server keeps its net.Server in `_srv`; watched to prove every socket closes.
  (server as unknown as { _srv: NetServer })._srv.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  silent.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  silentPort = (silent.address() as { port: number }).port;
});

afterAll(async () => {
  // Every connection the adapter opened has been closed.
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(openSockets.size).toBe(0);
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => silent.close(resolve));
});

async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const free = (probe.address() as { port: number }).port;
  await new Promise((resolve) => probe.close(resolve));
  return free;
}

const SECRET_REF = 'channel/ssh2';

function channel(settings: Record<string, unknown>): CompiledChannel {
  return {
    id: '0190a8f0-0000-7000-8000-0000000000d2',
    code: 'ssh2',
    name: 'ssh2',
    direction: 'in',
    type: 'sftp',
    settings: {
      host: '127.0.0.1',
      port,
      username: 'spur',
      hostKeys: [HOST_FINGERPRINT],
      inboundPath: '/in',
      connectTimeoutMs: 2_000,
      ...settings,
    } as CompiledChannel['settings'],
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  };
}

const registry = createChannelRegistry(createChannelSettingsRegistry());
registerSftpChannel(registry, OFF);
const logger = captureLogger();
const run = (settings: Record<string, unknown>, secrets: Record<string, string>) =>
  testChannel(channel(settings), {
    registry,
    secrets: createStaticSecretStore({ [SECRET_REF]: secrets }),
    clock: new TestClock(),
    logger,
  });

describe('sftp over ssh2 (in-process server)', () => {
  it('REQ-CH-006 with the pinned host key, password and key authentication succeed', async () => {
    expect(await run({}, { password: PASSWORD })).toMatchObject({ ok: true, errorCode: null });
    expect(await run({}, { privateKey: clientKey.private })).toMatchObject({ ok: true });
  });

  it('REQ-CH-006 unknown host key fails with CHANNEL_AUTH and no authentication reaches the server', async () => {
    authAttempts.length = 0;
    const result = await run({ hostKeys: [OTHER_PIN] }, { password: PASSWORD });
    expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    expect(authAttempts).toEqual([]);
    const error = await connectSftp(
      {
        host: '127.0.0.1',
        port,
        username: 'spur',
        hostKeys: [OTHER_PIN],
        connectTimeoutMs: 2_000,
        operationTimeoutMs: 2_000,
      },
      { password: PASSWORD },
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'CHANNEL_AUTH',
      details: { failure: 'host-key', offeredFingerprint: HOST_FINGERPRINT },
    });
    expect(authAttempts).toEqual([]);
  });

  it('REQ-CH-005 wrong password and wrong private key give CHANNEL_AUTH', async () => {
    authAttempts.length = 0;
    expect(await run({}, { password: 'wrong-password-value' })).toMatchObject({
      errorCode: 'CHANNEL_AUTH',
    });
    expect(await run({}, { privateKey: strangerKey.private })).toMatchObject({
      errorCode: 'CHANNEL_AUTH',
    });
    expect(authAttempts.length).toBeGreaterThan(0);
  });

  it('REQ-CH-005 an unreadable private key gives CONFIG_INVALID', async () => {
    expect(await run({}, { privateKey: 'not a key' })).toMatchObject({
      errorCode: 'CONFIG_INVALID',
    });
  });

  it('REQ-CH-005 a closed port and a handshake timeout give CHANNEL_UNREACHABLE', async () => {
    expect(await run({ port: await closedPort() }, { password: PASSWORD })).toMatchObject({
      errorCode: 'CHANNEL_UNREACHABLE',
    });
    expect(
      await run({ port: silentPort, connectTimeoutMs: 300 }, { password: PASSWORD }),
    ).toMatchObject({ errorCode: 'CHANNEL_UNREACHABLE' });
  });

  it('REQ-CH-004 logs and results of the failed runs contain no secret value', () => {
    const text = JSON.stringify(logger.lines);
    expect(logger.lines.length).toBeGreaterThan(5);
    for (const secret of [PASSWORD, 'wrong-password-value', strangerKey.private, 'not a key']) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('sftp under an enforced destination policy (WP-413)', () => {
  // Loopback is allowed through an operator network so the in-process server can be reached;
  // the name resolves to it through a fake resolver.
  const policed = createChannelRegistry(createChannelSettingsRegistry());
  registerSftpChannel(policed, {
    destinations: { enforce: true, allowedNetworks: ['127.0.0.1/32'] },
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  const runPoliced = (settings: Record<string, unknown>) =>
    testChannel(channel({ host: 'sftp.partner.test', ...settings }), {
      registry: policed,
      secrets: createStaticSecretStore({ [SECRET_REF]: { password: PASSWORD } }),
      clock: new TestClock(),
    });

  it('REQ-CH-006 REQ-SEC-012 the pinned host key still applies: the right key connects, a wrong one gives CHANNEL_AUTH (AC6)', async () => {
    expect(await runPoliced({})).toMatchObject({ ok: true, errorCode: null });
    authAttempts.length = 0;
    expect(await runPoliced({ hostKeys: [OTHER_PIN] })).toMatchObject({
      ok: false,
      errorCode: 'CHANNEL_AUTH',
      message: 'The remote host key is unknown or does not match the pinned key',
    });
    expect(authAttempts).toEqual([]);
  });
});
