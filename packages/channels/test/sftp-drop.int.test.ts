import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import SftpClient from 'ssh2-sftp-client';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { pollChannel, toChannelError } from '../src/index.ts';
import { createChannelRegistry } from '../src/registry.ts';
import {
  connectSftp,
  createSftpInboundAdapter,
  createSftpOutboundAdapter,
  registerSftpChannel,
  type SftpConnect,
} from '../src/sftp/index.ts';
import { createChannelStateStore } from '../src/state.ts';
import type { OutgoingFile } from '../src/types.ts';
import { CONTRACT_BYTES, createReferenceSink, createStaticSecretStore } from '../testing/index.ts';
import { type CutProxy, startCutProxy } from './cut-proxy.ts';
import { captureLogger, OFF, TENANT } from './helpers.ts';

// A connection dropped mid-operation is a channel outage, not a product fault: the poll or send
// fails with CHANNEL_UNREACHABLE (retryable), never INTERNAL (found on PR #299). The drop is real:
// a TCP proxy in front of the atmoz/sftp twin destroys both sockets while the transfer runs.
// Its own twin, so the failed logins of sftp.int.test.ts cannot make sshd refuse these
// connections (OpenSSH penalises a source address after failed authentications).

const USER = 'spur';
const PASSWORD = 'int-test-sftp-drop-password';
const SECRET_REF = 'channel/sftp-drop';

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
let hostKeys: string[] = [];
let driver: SftpClient;
let proxy: CutProxy;
let folderCount = 0;

beforeAll(async () => {
  container = await new GenericContainer(composeSftpImage())
    .withCommand([`${USER}:${PASSWORD}:1001::upload`])
    .withExposedPorts(22)
    .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
    .start();
  const host = container.getHost();
  const port = container.getMappedPort(22);
  const prints = await container.exec([
    'sh',
    '-c',
    'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
  ]);
  hostKeys = [...prints.output.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
  expect(hostKeys.length).toBeGreaterThan(0);
  driver = new SftpClient('driver');
  await driver.connect({ host, port, username: USER, password: PASSWORD });
  proxy = await startCutProxy(host, port);
});

afterAll(async () => {
  await proxy?.close();
  await driver?.end();
  await container?.stop();
});

/** A fresh folder tree for one test: `<base>/in`, `<base>/out`. */
async function freshFolders(): Promise<string> {
  const base = `/upload/d${++folderCount}`;
  for (const sub of ['in', 'out']) await driver.mkdir(`${base}/${sub}`, true);
  return base;
}

const names = async (dir: string) => (await driver.list(dir)).map((e) => e.name).sort();

// Ahead of the twin's clock, so a file written now is old enough for `minAgeSeconds: 0`.
const clockNow = () => new TestClock(new Date(Date.now() + 5_000));

/** Through the proxy, with the twin's host keys pinned. */
const viaProxy = () => ({
  host: proxy.host,
  port: proxy.port,
  username: USER,
  hostKeys,
  connectTimeoutMs: 10_000,
});

function channel(direction: 'in' | 'out', settings: Record<string, unknown>): CompiledChannel {
  return {
    id: '0190a8f0-0000-7000-8000-0000000000d4',
    code: `sftp-drop-${direction}`,
    name: 'SFTP twin behind a cutting proxy',
    direction,
    type: 'sftp',
    settings: { ...viaProxy(), ...settings } as CompiledChannel['settings'],
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  };
}

const registry = createChannelRegistry(createChannelSettingsRegistry());
registerSftpChannel(registry, { ...OFF, idleCloseMs: 200 });
const logger = captureLogger();

/** 1.5 MB with a pattern, so a payload leak is recognisable and a truncation detectable. */
const big = Uint8Array.from({ length: 1_500_000 }, (_, i) => (i * 31 + (i >> 8)) % 256);

function outgoing(filename: string, bytes: Uint8Array): OutgoingFile {
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a8',
    filename,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([Buffer.from(bytes)]),
  };
}

function pollViaProxy(
  base: string,
  sink: Parameters<typeof pollChannel>[1]['sink'],
  pollRegistry = registry,
) {
  const clock = clockNow();
  const tracking = createMemoryTrackingStore({ clock });
  return pollChannel(
    channel('in', {
      inboundPath: `${base}/in`,
      minAgeSeconds: 0,
      postAction: 'delete',
      operationTimeoutMs: 20_000,
    }),
    {
      tenantId: TENANT,
      registry: pollRegistry,
      secrets: createStaticSecretStore({ [SECRET_REF]: { password: PASSWORD } }),
      state: createChannelStateStore(tracking, clock, TENANT),
      sink,
      clock,
      logger,
      runId: '0190a8f0-0000-7000-8000-0000000000e1',
    },
  );
}

function referenceSink() {
  const clock = clockNow();
  return createReferenceSink({
    blobs: new MemoryBlobStore({ clock }),
    tracking: createMemoryTrackingStore({ clock }),
    clock,
  });
}

/** The catalogue error a caught failure becomes, with nothing secret or from the payload. */
function expectSafeUnreachable(error: unknown): void {
  const mapped = toChannelError(error);
  expect(mapped.code).toBe('CHANNEL_UNREACHABLE');
  const text = JSON.stringify({
    message: mapped.message,
    details: mapped.details,
    logs: logger.lines,
  });
  const payload = Buffer.from(big);
  for (const secret of [
    PASSWORD,
    payload.toString('base64').slice(1_000, 1_100),
    payload.subarray(4_096, 4_160).toString('latin1'),
  ]) {
    expect(text).not.toContain(secret);
  }
}

const ctx = () => ({
  tenantId: TENANT,
  channel: channel('in', {}),
  runId: 'r',
  clock: clockNow(),
  logger,
  signal: new AbortController().signal,
});

describe('sftp connection dropped mid-operation (REQ-CH-005)', () => {
  it('positive control: a send and a poll through the proxy succeed when nothing is dropped', async () => {
    const base = await freshFolders();
    const settings = registry.parseSettings('sftp', 'out', {
      ...viaProxy(),
      outboundPath: `${base}/in`,
    });
    await createSftpOutboundAdapter(OFF).send(
      { ...ctx(), channel: channel('out', {}) },
      outgoing('OK.edi', big),
      settings as never,
      { password: PASSWORD },
    );
    const result = await pollViaProxy(base, referenceSink());
    expect(result).toMatchObject({ received: 1, failed: 0 });
    expect(result.errorCode).toBeUndefined();
  });

  it.each(['close', 'reset'] as const)(
    'REQ-CH-005 a connection dropped (%s) mid-download fails the poll with CHANNEL_UNREACHABLE and nothing is received',
    async (how) => {
      const base = await freshFolders();
      await driver.put(Buffer.from(big), `${base}/in/DROP.edi`);
      const reference = referenceSink();
      let caught: unknown;
      const sink: typeof reference = {
        received: reference.received,
        async receive(tenantId, ch, file, opts) {
          try {
            return await reference.receive(
              tenantId,
              ch,
              {
                ...file,
                async open() {
                  const source = await file.open();
                  let dropped = false;
                  // Cut after the first chunk arrived: the download is under way.
                  const cutting = new Transform({
                    transform(chunk, _encoding, done) {
                      if (!dropped) {
                        dropped = true;
                        proxy.cut(how);
                      }
                      done(null, chunk);
                    },
                  });
                  source.on('error', (error) => cutting.destroy(error));
                  return source.pipe(cutting);
                },
              },
              opts,
            );
          } catch (error) {
            caught = error;
            throw error;
          }
        },
      } as typeof reference;
      const result = await pollViaProxy(base, sink);
      expect(result).toMatchObject({ received: 0, failed: 1, errorCode: 'CHANNEL_UNREACHABLE' });
      // The half-downloaded file is not counted as received.
      expect(reference.received).toEqual([]);
      expectSafeUnreachable(caught);
      // The remote file is left in place for the next poll (post-action `delete` did not run).
      expect(await names(`${base}/in`)).toEqual(['DROP.edi']);
    },
  );

  it('REQ-CH-005 a connection dropped during the listing fails the poll with CHANNEL_UNREACHABLE', async () => {
    const base = await freshFolders();
    await driver.put(Buffer.from(CONTRACT_BYTES), `${base}/in/LIST.edi`);
    // Connect through the proxy, then drop the connection before the listing is answered.
    const cutAfterConnect: SftpConnect = async (s, secrets, signal) => {
      const session = await connectSftp(s, secrets, signal);
      proxy.cut();
      return session;
    };
    const cutting = createChannelRegistry(createChannelSettingsRegistry());
    registerSftpChannel(cutting, { ...OFF, idleCloseMs: 200, connect: cutAfterConnect });
    const result = await pollViaProxy(base, referenceSink(), cutting);
    expect(result).toMatchObject({ received: 0, errorCode: 'CHANNEL_UNREACHABLE' });

    const adapter = createSftpInboundAdapter({ ...OFF, connect: cutAfterConnect });
    const settings = registry.parseSettings('sftp', 'in', {
      ...viaProxy(),
      inboundPath: `${base}/in`,
    });
    const error = await (async () => {
      for await (const _ of adapter.poll?.(ctx(), settings as never, { password: PASSWORD }) ??
        []) {
        // Nothing is listed.
      }
    })().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
    expectSafeUnreachable(error);
  });

  it('REQ-CH-005 REQ-ENG-006 a connection dropped mid-upload fails the send with CHANNEL_UNREACHABLE and leaves no final name', async () => {
    const base = await freshFolders();
    const settings = registry.parseSettings('sftp', 'out', {
      ...viaProxy(),
      outboundPath: `${base}/out`,
      operationTimeoutMs: 20_000,
    });
    const chunk = 64 * 1024;
    let sent = 0;
    const file: OutgoingFile = {
      ...outgoing('UPLOAD.edi', big),
      open: async () =>
        Readable.from(
          (function* () {
            for (let at = 0; at < big.length; at += chunk) {
              // Cut once a few chunks are on the wire: the upload is under way.
              if (++sent === 4) proxy.cut();
              yield Buffer.from(big.subarray(at, at + chunk));
            }
          })(),
        ),
    };
    const started = Date.now();
    const error = await createSftpOutboundAdapter(OFF)
      .send({ ...ctx(), channel: channel('out', {}) }, file, settings as never, {
        password: PASSWORD,
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
    expectSafeUnreachable(error);
    // Settled by the drop itself, not by the 20 s stall watchdog.
    expect(Date.now() - started).toBeLessThan(15_000);
    // A partial upload never reaches the final name, so it is never taken as delivered.
    expect(await names(`${base}/out`)).not.toContain('UPLOAD.edi');
  });
});
