import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry, SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import ssh2 from 'ssh2';
import SftpClient from 'ssh2-sftp-client';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { tempName } from '../src/filename.ts';
import { type CommonInboundSettings, pollChannel } from '../src/index.ts';
import { createChannelRegistry } from '../src/registry.ts';
import {
  connectSftp,
  createSftpInboundAdapter,
  createSftpOutboundAdapter,
  registerSftpChannel,
  type SftpConnect,
} from '../src/sftp/index.ts';
import { createChannelStateStore } from '../src/state.ts';
import { testChannel } from '../src/test-connection.ts';
import type { OutgoingFile } from '../src/types.ts';
import {
  CONTRACT_BYTES,
  createReferenceSink,
  createStaticSecretStore,
  describeInboundChannel,
  describeOutboundChannel,
  readAll,
  stallingFile,
} from '../testing/index.ts';
import { captureLogger, OFF, TENANT } from './helpers.ts';
import { ed25519KeyPair } from './ssh-keys.ts';

// WP-403 against the atmoz/sftp twin pinned in docker/compose.yaml (WP-002, Q-017), on a
// random host port. The test reads the twin's host key fingerprints at start-up and pins them.

const USER = 'spur';
const PASSWORD = 'int-test-sftp-password';
const UID = 1001;
const HOME = `/home/${USER}`;
const clientKey = ed25519KeyPair();
const strangerKey = ed25519KeyPair();

function composeSftpImage(): string {
  const file = fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url));
  const compose = parse(readFileSync(file, 'utf8')) as {
    services?: Record<string, { image?: unknown } | undefined>;
  };
  const image = compose.services?.sftp?.image;
  if (typeof image !== 'string') throw new Error('docker/compose.yaml has no sftp image');
  return image;
}

let container: StartedTestContainer;
let host = '';
let port = 0;
let hostKeys: string[] = [];
let driver: SftpClient;
let folderCount = 0;

async function exec(command: string): Promise<string> {
  const result = await container.exec(['sh', '-c', command]);
  if (result.exitCode !== 0) throw new Error(`exec failed: ${command}: ${result.output}`);
  return result.output;
}

async function containerLogs(): Promise<string> {
  const stream = await container.logs();
  const chunks: string[] = [];
  stream.on('data', (chunk: Buffer | string) => chunks.push(chunk.toString()));
  await new Promise((resolve) => setTimeout(resolve, 300));
  stream.destroy();
  return chunks.join('');
}

beforeAll(async () => {
  container = await new GenericContainer(composeSftpImage())
    .withCommand([`${USER}:${PASSWORD}:${UID}::upload`])
    .withCopyContentToContainer([
      { content: `${clientKey.public}\n`, target: `${HOME}/.ssh/keys/id.pub` },
    ])
    .withExposedPorts(22)
    .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
    .start();
  host = container.getHost();
  port = container.getMappedPort(22);
  const prints = await exec('for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done');
  hostKeys = [...prints.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
  expect(hostKeys.length).toBeGreaterThan(0);
  driver = new SftpClient('driver');
  await driver.connect({ host, port, username: USER, password: PASSWORD });
});

afterAll(async () => {
  await driver?.end();
  await container?.stop();
});

/** A fresh folder tree for one test: `<base>/in`, `<base>/done`, `<base>/out`. */
async function freshFolders(): Promise<string> {
  const base = `/upload/t${++folderCount}`;
  for (const sub of ['in', 'done', 'out']) await driver.mkdir(`${base}/${sub}`, true);
  return base;
}

const names = async (dir: string) => (await driver.list(dir)).map((e) => e.name).sort();

/** Real connections, with the writes and renames the adapter made, for the contract check. */
function recordingConnect(base: string) {
  const ops: string[] = [];
  const rel = (path: string) => path.slice(`${base}/out/`.length);
  const connect: SftpConnect = async (s, secrets, signal) => {
    const session = await connectSftp(s, secrets, signal);
    return {
      ...session,
      async write(path, source, writeSignal) {
        await session.write(path, source, writeSignal);
        ops.push(`write:${rel(path)}`);
      },
      async rename(from, to, overwrite) {
        await session.rename(from, to, overwrite);
        ops.push(`rename:${rel(from)}->${rel(to)}`);
      },
    };
  };
  return { connect, ops };
}

// Ahead of the twin's clock, so a file written now is old enough for `minAgeSeconds: 0`.
const clockNow = () => new TestClock(new Date(Date.now() + 5_000));

const connection = () => ({ host, port, username: USER, hostKeys, connectTimeoutMs: 10_000 });

describeInboundChannel('sftp (atmoz/sftp twin)', async () => {
  const base = await freshFolders();
  const clock = clockNow();
  return {
    adapter: createSftpInboundAdapter({ ...OFF, idleCloseMs: 200 }),
    settings: { ...connection(), inboundPath: `${base}/in` },
    secrets: { password: PASSWORD },
    wrongSecrets: { password: 'wrong-password' },
    unreachableSettings: { ...connection(), port: await closedPort(), inboundPath: '/upload' },
    moveTo: `${base}/done`,
    remote: {
      put: async (name, bytes) => {
        await driver.put(Buffer.from(bytes), `${base}/in/${name}`);
      },
      append: async (name, bytes) => {
        await driver.append(Buffer.from(bytes), `${base}/in/${name}`);
      },
      names: () => names(`${base}/in`),
      movedNames: () => names(`${base}/done`),
    },
    tracking: createMemoryTrackingStore({ clock }),
    blobs: new MemoryBlobStore({ clock }),
    clock,
  };
});

describeOutboundChannel('sftp (atmoz/sftp twin)', async () => {
  const base = await freshFolders();
  const { connect, ops } = recordingConnect(base);
  return {
    adapter: createSftpOutboundAdapter({ ...OFF, connect }),
    settings: { ...connection(), outboundPath: `${base}/out` },
    secrets: { password: PASSWORD },
    wrongSecrets: { password: 'wrong-password' },
    unreachableSettings: { ...connection(), port: await closedPort(), outboundPath: '/upload' },
    remote: {
      put: async (name, bytes) => {
        await driver.put(Buffer.from(bytes), `${base}/out/${name}`);
      },
      read: async (name) => {
        const path = `${base}/out/${name}`;
        if ((await driver.exists(path)) === false) return undefined;
        return new Uint8Array(await driver.get(path));
      },
      names: () => names(`${base}/out`),
      operations: async () => ops,
    },
    clock: clockNow(),
  };
});

async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const free = (probe.address() as { port: number }).port;
  await new Promise((resolve) => probe.close(resolve));
  return free;
}

const SECRET_REF = 'channel/sftp-int';

function channel(direction: 'in' | 'out', settings: Record<string, unknown>): CompiledChannel {
  return {
    id: '0190a8f0-0000-7000-8000-0000000000d3',
    code: `sftp-${direction}`,
    name: 'SFTP twin',
    direction,
    type: 'sftp',
    settings: { ...connection(), ...settings } as CompiledChannel['settings'],
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  };
}

const registry = createChannelRegistry(createChannelSettingsRegistry());
registerSftpChannel(registry, { ...OFF, idleCloseMs: 200 });
const logger = captureLogger();
const thrown: unknown[] = [];

function env(base: string, secrets: Record<string, string> = { password: PASSWORD }) {
  const clock = clockNow();
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const secretStore = createStaticSecretStore({ [SECRET_REF]: secrets });
  const state = createChannelStateStore(tracking, clock, TENANT);
  let run = 0;
  const poll = (
    common: Partial<CommonInboundSettings> & Record<string, unknown>,
    sink = createReferenceSink({ blobs, tracking, clock }),
  ) =>
    pollChannel(channel('in', { inboundPath: `${base}/in`, ...common }), {
      tenantId: TENANT,
      registry,
      secrets: secretStore,
      state,
      sink,
      clock,
      logger,
      runId: `0190a8f0-0000-7000-8000-${(++run).toString(16).padStart(12, '0')}`,
    }).then((result) => ({ result, sink }));
  const test = (direction: 'in' | 'out', settings: Record<string, unknown> = {}) =>
    testChannel(
      channel(direction, {
        ...(direction === 'in' ? { inboundPath: `${base}/in` } : { outboundPath: `${base}/out` }),
        ...settings,
      }),
      { registry, secrets: secretStore, clock, logger, timeoutMs: 20_000 },
    );
  return { clock, blobs, poll, test };
}

function outgoing(filename: string, bytes: Uint8Array): OutgoingFile {
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a7',
    filename,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([Buffer.from(bytes)]),
  };
}

const OTHER_PIN = `SHA256:${Buffer.alloc(32, 3).toString('base64').replace(/=+$/, '')}`;
const authLines = (logs: string) =>
  logs.split('\n').filter((l) => /(Accepted|Failed) (password|publickey)|Invalid user/.test(l));

describe('sftp against the atmoz/sftp twin', () => {
  it('REQ-CH-006 pinned host key passes; another pin fails test and poll with CHANNEL_AUTH before authentication', async () => {
    const base = await freshFolders();
    const e = env(base);
    expect(await e.test('in')).toMatchObject({ ok: true, errorCode: null });
    expect(await e.test('out')).toMatchObject({ ok: true, errorCode: null });
    await driver.put(Buffer.from(CONTRACT_BYTES), `${base}/in/pinned.edi`);

    const before = authLines(await containerLogs()).length;
    expect(await e.test('in', { hostKeys: [OTHER_PIN] })).toMatchObject({
      ok: false,
      errorCode: 'CHANNEL_AUTH',
    });
    const { result } = await e.poll({ hostKeys: [OTHER_PIN], minAgeSeconds: 0 });
    expect(result).toMatchObject({ received: 0, errorCode: 'CHANNEL_AUTH' });
    // sshd logs every authentication attempt; none came from the refused connections.
    expect(authLines(await containerLogs()).length).toBe(before);
    expect(await names(`${base}/in`)).toEqual(['pinned.edi']);

    // Positive control: a refused password does show up in the same log.
    const wrong = env(base, { password: 'not-the-password' });
    expect(await wrong.test('in')).toMatchObject({ errorCode: 'CHANNEL_AUTH' });
    expect(authLines(await containerLogs()).length).toBeGreaterThan(before);
  });

  it('REQ-CH-006 private key authentication with the pinned host key passes', async () => {
    const base = await freshFolders();
    const e = env(base, { privateKey: clientKey.private });
    expect(await e.test('in')).toMatchObject({ ok: true });
  });

  it('REQ-CH-002 filters by glob and by regex, downloads byte-exact and stores through the sink', async () => {
    const base = await freshFolders();
    for (const name of ['ORDERS_1.edi', 'ORDERS_2.EDI', 'invoice.xml']) {
      await driver.put(Buffer.from(CONTRACT_BYTES), `${base}/in/${name}`);
    }
    await driver.mkdir(`${base}/in/nested.edi`);
    const e = env(base);
    const glob = await e.poll({
      minAgeSeconds: 0,
      postAction: 'leave',
      include: { kind: 'glob', pattern: '*.edi' },
    });
    expect(glob.result).toMatchObject({ received: 1, skipped: { filtered: 2 } });
    expect(glob.sink.received.map((r) => r.filename)).toEqual(['ORDERS_1.edi']);
    const [record] = glob.sink.received;
    expect(await readAll(await e.blobs.get(record?.blobKey ?? ''))).toEqual(CONTRACT_BYTES);

    const regex = await e.poll({
      minAgeSeconds: 0,
      postAction: 'leave',
      include: { kind: 'regex', pattern: '^ORDERS_\\d+\\.EDI$' },
    });
    expect(regex.sink.received.map((r) => r.filename)).toEqual(['ORDERS_2.EDI']);
  });

  it('REQ-CH-002 an sftp poll skips a temporary upload name and leaves it on delete (WP-415 AC1, AC4)', async () => {
    const base = await freshFolders();
    const temp = tempName('orders.edi');
    for (const name of [temp, 'orders2.edi']) {
      await driver.put(Buffer.from(CONTRACT_BYTES), `${base}/in/${name}`);
    }
    const e = env(base);
    const { result, sink } = await e.poll({ minAgeSeconds: 0, postAction: 'delete' });
    expect(result).toMatchObject({ received: 1, failed: 0, skipped: { unstable: 0 } });
    expect(sink.received.map((r) => r.filename)).toEqual(['orders2.edi']);
    expect(await names(`${base}/in`)).toEqual([temp]);
  });

  it('REQ-CH-002 a download read late and slowly is still byte-exact', async () => {
    const base = await freshFolders();
    const big = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 7) % 256);
    await driver.put(Buffer.from(big), `${base}/in/big.edi`);
    const adapter = createSftpInboundAdapter({ ...OFF, idleCloseMs: 0 });
    const settings = registry.parseSettings('sftp', 'in', {
      ...connection(),
      inboundPath: `${base}/in`,
      operationTimeoutMs: 2_000,
    });
    const ctx = {
      tenantId: TENANT,
      channel: channel('in', {}),
      runId: 'r',
      clock: clockNow(),
      logger,
      signal: new AbortController().signal,
    };
    const files = [];
    for await (const file of adapter.poll?.(ctx, settings as never, { password: PASSWORD }) ?? []) {
      files.push(file);
    }
    expect(files.map((f) => [f.name, f.size])).toEqual([['big.edi', big.length]]);
    const stream = await files[0]?.open();
    if (stream === undefined) throw new Error('no stream');
    // Longer than the operation timeout: a paused reader is not a stalled transfer.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(new Uint8Array(Buffer.concat(chunks))).toEqual(big);
  });

  it('REQ-CH-002 the remote file is untouched when the sink rejects', async () => {
    const base = await freshFolders();
    await driver.put(Buffer.from(CONTRACT_BYTES), `${base}/in/kept.edi`);
    const e = env(base);
    const failing = {
      received: [],
      receive: async (_t: string, _c: CompiledChannel, file: { open(): Promise<Readable> }) => {
        await readAll(await file.open());
        throw new SpurError('INTERNAL', 'sink refused');
      },
    };
    for (const postAction of ['delete', 'move'] as const) {
      const { result } = await e.poll(
        {
          minAgeSeconds: 0,
          postAction,
          ...(postAction === 'move' ? { moveTo: `${base}/done` } : {}),
        },
        failing as never,
      );
      expect(result).toMatchObject({ received: 0, failed: 1 });
    }
    expect(await names(`${base}/in`)).toEqual(['kept.edi']);
    expect(await names(`${base}/done`)).toEqual([]);
    expect(new Uint8Array(await driver.get(`${base}/in/kept.edi`))).toEqual(CONTRACT_BYTES);
  });

  it('REQ-ENG-006 an aborted upload leaves neither the final nor the temporary name', async () => {
    const base = await freshFolders();
    const controller = new AbortController();
    const { file } = stallingFile('STOP.edi', new Uint8Array(400_000), controller);
    const settings = registry.parseSettings('sftp', 'out', {
      ...connection(),
      outboundPath: `${base}/out`,
    });
    const sending = createSftpOutboundAdapter(OFF).send(
      {
        tenantId: TENANT,
        channel: channel('out', {}),
        runId: 'r',
        clock: clockNow(),
        logger,
        signal: controller.signal,
      },
      file,
      settings as never,
      { password: PASSWORD },
    );
    await expect(sending).rejects.toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
    expect(await names(`${base}/out`)).toEqual([]);
  });

  describe('typed failures (REQ-CH-005)', () => {
    it('REQ-CH-005 wrong password and wrong private key give CHANNEL_AUTH', async () => {
      const base = await freshFolders();
      const byPassword = env(base, { password: 'wrong-password-int' });
      expect(await byPassword.test('in')).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
      const polled = await byPassword.poll({ minAgeSeconds: 0 });
      expect(polled.result.errorCode).toBe('CHANNEL_AUTH');
      const byKey = env(base, { privateKey: strangerKey.private });
      expect(await byKey.test('out')).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    });

    it('REQ-CH-005 a closed port gives CHANNEL_UNREACHABLE', async () => {
      const base = await freshFolders();
      const e = env(base);
      expect(await e.test('in', { host: '127.0.0.1', port: await closedPort() })).toMatchObject({
        ok: false,
        errorCode: 'CHANNEL_UNREACHABLE',
      });
    });

    it('REQ-CH-005 an operation timeout gives CHANNEL_UNREACHABLE', async () => {
      const base = await freshFolders();
      // Opening a FIFO with no reader for writing blocks the server's open request.
      await exec(
        `mkfifo ${HOME}${base}/out/STUCK.edi && chown ${UID} ${HOME}${base}/out/STUCK.edi`,
      );
      const adapter = createSftpOutboundAdapter(OFF);
      const settings = registry.parseSettings('sftp', 'out', {
        ...connection(),
        outboundPath: `${base}/out`,
        supportsRename: false,
        operationTimeoutMs: 1_000,
      });
      const started = Date.now();
      const error = await adapter
        .send(
          {
            tenantId: TENANT,
            channel: channel('out', {}),
            runId: 'r',
            clock: clockNow(),
            logger,
            signal: new AbortController().signal,
          },
          outgoing('STUCK.edi', CONTRACT_BYTES),
          settings as never,
          { password: PASSWORD },
        )
        .catch((e: unknown) => e);
      thrown.push(error);
      expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
      expect(Date.now() - started).toBeLessThan(15_000);
    });

    it('REQ-CH-004 REQ-CON-008 logs and errors of these runs hold no secret and no payload', async () => {
      const base = await freshFolders();
      const e = env(base, { password: 'wrong-password-int' });
      thrown.push(
        await createSftpInboundAdapter(OFF)
          .test(
            registry.parseSettings('sftp', 'in', {
              ...connection(),
              inboundPath: '/upload',
            }) as never,
            { privateKey: strangerKey.private },
          )
          .catch((err: unknown) => err),
      );
      await e.test('in');
      const text = JSON.stringify([
        logger.lines,
        thrown.map((t) =>
          t instanceof Error ? { ...t, message: t.message, stack: t.stack, cause: t.cause } : t,
        ),
      ]);
      expect(logger.lines.length).toBeGreaterThan(3);
      const payload = Buffer.from(CONTRACT_BYTES);
      for (const secret of [
        PASSWORD,
        'wrong-password-int',
        clientKey.private,
        strangerKey.private,
        payload.toString('base64'),
        payload.toString('latin1').slice(32, 96),
      ]) {
        expect(text).not.toContain(secret);
      }
    });
  });
});
