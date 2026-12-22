import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import {
  type BigboxConfig,
  type ChaosConfig,
  type FlatfileConfig,
  loadPersona,
  type PersonaConfig,
  type PersonaName,
  type RetailcoConfig,
} from '../src/config.ts';
import {
  defaultContextParts,
  type SimClock,
  type SimContext,
  type SimLogEntry,
  systemClock,
} from '../src/context.ts';
import { localFolder, type RemoteFolder } from '../src/remote.ts';
import type { SftpEndpoint } from '../src/sftp.ts';
import { WebhookInbox } from '../src/webhook.ts';

/** What test contexts logged; cleared after each test. */
export const logged: SimLogEntry[] = [];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  logged.length = 0;
  while (cleanups.length > 0) await cleanups.pop()?.();
});

export const onCleanup = (fn: () => Promise<void>): void => {
  cleanups.push(fn);
};

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'spur-sim-test-'));
  onCleanup(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const FAST = { responseTimeoutSeconds: 0.3, pollIntervalMs: 20, settleMs: 0 };

/** A committed persona with test timings. */
export function persona<N extends PersonaName>(
  name: N,
  overrides: Partial<PersonaConfig> = {},
): Extract<PersonaConfig, { persona: N }> {
  return { ...loadPersona(name), timing: FAST, ...overrides } as Extract<
    PersonaConfig,
    { persona: N }
  >;
}

export const retailco = (o: Partial<RetailcoConfig> = {}) => persona('retailco', o);
export const bigbox = (o: Partial<BigboxConfig> = {}) => persona('bigbox', o);
export const flatfile = (o: Partial<FlatfileConfig> = {}) => persona('flatfile', o);
export function chaos(o: Partial<ChaosConfig> = {}): ChaosConfig {
  const base = persona('chaos');
  return {
    ...base,
    ...o,
    faults: {
      ...base.faults,
      duplicateGapMs: 10,
      ackDelaySeconds: 0.05,
      latencyMs: 30,
      bytesPerSecond: 1_000_000,
      dropAfterBytes: 4096,
      flakyFileLines: 400,
      ...o.faults,
    },
  };
}

export const SFTP: SftpEndpoint = {
  host: '127.0.0.1',
  port: 22,
  username: 'spur',
  password: 'test-only-password',
};

/**
 * A clock that never waits: each `sleep` moves time forward and then runs `onSleep(step)`, so a
 * test decides exactly what arrives between two polls (no wall-clock races).
 */
export function steppedClock(
  onSleep: (step: number) => Promise<void> = async () => undefined,
): SimClock & { slept: number[] } {
  let now = Date.parse('2026-12-21T10:00:00.000Z');
  const slept: number[] = [];
  return {
    slept,
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
      await onSleep(slept.length - 1);
    },
  };
}

/** A context whose SFTP is a local folder; override any part. */
export function testContext(root: string, overrides: Partial<SimContext> = {}): SimContext {
  return {
    ...defaultContextParts,
    seed: 'test-seed',
    clock: systemClock,
    sftp: SFTP,
    openSftp: async () => localFolder(join(root, 'sftp')),
    as2StubRoot: join(root, 'as2'),
    webhooks: new WebhookInbox(),
    log: (entry: SimLogEntry) => logged.push(entry),
    ...overrides,
  };
}

/**
 * A stand-in file server over raw TCP, so the fault proxy shapes real traffic in unit tests:
 * the client sends `<name>\n<length>\n<bytes>`, the server stores it and answers `ok`.
 */
export async function tcpFileServer(root: string): Promise<{ port: number; server: Server }> {
  const store = localFolder(root);
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const first = buffer.indexOf(10);
      const second = buffer.indexOf(10, first + 1);
      if (first < 0 || second < 0) return;
      const header = buffer.subarray(0, second).toString().split('\n');
      const length = Number(header[1]);
      const body = buffer.subarray(second + 1);
      if (body.length < length) return;
      const [dir, name] = (header[0] ?? '').split('|');
      store.put(dir ?? '', name ?? '', body.subarray(0, length)).then(() => socket.end('ok'));
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  onCleanup(() => new Promise((resolve) => server.close(() => resolve())));
  const address = server.address();
  return { port: typeof address === 'object' && address ? address.port : 0, server };
}

/** A RemoteFolder whose uploads go over TCP to `tcpFileServer` at the endpoint given. */
export function tcpFolder(endpoint: { host: string; port: number }, root: string): RemoteFolder {
  const local = localFolder(root);
  return {
    put: (dir, name, bytes) =>
      new Promise((resolve, reject) => {
        const socket: Socket = connect(endpoint.port, endpoint.host);
        let reply = '';
        socket.on('data', (d: Buffer) => {
          reply += d.toString();
        });
        socket.on('error', () => reject(new Error('dropped')));
        socket.on('close', () => (reply === 'ok' ? resolve() : reject(new Error('dropped'))));
        socket.write(`${dir}|${name}\n${bytes.length}\n`);
        socket.write(bytes);
      }),
    list: (dir) => local.list(dir),
    get: (dir, name) => local.get(dir, name),
    close: async () => undefined,
  };
}

/**
 * Runs `fn` every `ms` without overlap, ignoring its errors (a stand-in for Spur that races the
 * persona); returns the stop function.
 */
export function every(ms: number, fn: () => Promise<void>): () => void {
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (stopped) return;
    await fn().catch(() => undefined);
    if (!stopped) timer = setTimeout(tick, ms);
  };
  let timer = setTimeout(tick, ms);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
