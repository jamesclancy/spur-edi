import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, connect, createServer as createTcpServer, type Socket } from 'node:net';
import { MemoryJobQueue } from '@spur/adapters-local';
import { DEMO_IDS } from '@spur/db';
import { SENT_EVENT_CODE } from '@spur/engine';
import type { ArtifactEvent, Clock, CompiledChannel, CompiledConfig } from '@spur/ports';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { demoConfig } from '../../src/local/index.ts';
import { demoSetup, startDemoWorker, waitFor } from '../local/support.ts';
import { dropFiles, interchange, TENANT } from './support.ts';

// WP-608b AC4: slow and flaky partner twins. The demo route's outbound leg goes to an HTTP twin in
// this process, or to the compose SFTP twin through a TCP proxy in this process. Each twin first
// drops connections, then refuses (HTTP 503) or keeps dropping (SFTP), then recovers and answers
// slowly. The worker runs on `dev:lite` adapters with a test clock, moved on while nothing is in
// flight, so the minutes of the backoff schedule pass in seconds (REQ-ENG-006, NFR-02).

/** A clock the test moves on; the memory queue's delays and visibility follow it. */
class TestClock implements Clock {
  offsetMs = 0;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
}

type Mode = 'drop' | 'refuse' | 'slow';
/**
 * Drop until 3 minutes after the first attempt, then refuse until 15 minutes, then slow. Attempts
 * fall at 0, 1, 6 and 21 minutes, so each window has minutes of margin either side.
 */
function faultSchedule(clock: Clock) {
  let first: number | undefined;
  return (): Mode => {
    const now = clock.now().getTime();
    first ??= now;
    if (now < first + 3 * 60_000) return 'drop';
    return now < first + 15 * 60_000 ? 'refuse' : 'slow';
  };
}

/** Requests and connections the twins have open: the clock moves only while this is 0. */
let inFlight = 0;
let lastActivity = Date.now();
const busy = <T>(run: () => Promise<T>): Promise<T> => {
  inFlight += 1;
  return run().finally(() => {
    inFlight -= 1;
    lastActivity = Date.now();
  });
};

// Three by default; SPUR_CHAOS_FILES raises it for a longer run by hand (SPEC-Q-861).
const FILES = Number(process.env.SPUR_CHAOS_FILES ?? 3);
/**
 * Three failed attempts per file: the first three steps of section 10's backoff schedule (1, 5
 * and 15 minutes), written out rather than read from the engine, so a changed schedule fails here.
 */
const EXPECTED_WAITS = [60, 300, 900];

async function runAgainst(
  outbound: (
    clock: Clock,
  ) => Promise<{ channel: Partial<CompiledChannel>; secret?: Record<string, string> }>,
  received: () => Promise<string[]>,
) {
  const clock = new TestClock();
  const setup = await demoSetup({ SPUR_QUEUE_VISIBILITY_SECONDS: '3600' });
  const { channel, secret } = await outbound(clock);
  const worker = await startDemoWorker(setup, {
    clock,
    housekeeping: false,
    publishSnapshots: async (adapters) => {
      if (secret !== undefined) await adapters.secrets.put('channel/twin', secret);
      const config: CompiledConfig = demoConfig(setup.input, adapters.clock);
      const channels = config.channels.map((c) =>
        c.id === DEMO_IDS.channels.out
          ? { ...c, ...channel, ...(secret === undefined ? {} : { secretRef: 'channel/twin' }) }
          : c,
      );
      await adapters.configSnapshots.publish(TENANT, { ...config, channels });
    },
  });
  const { tracking, queue } = worker.runtime.adapters;
  const files = Array.from({ length: FILES }, (_, i) => ({
    name: `twin-${i}.edi`,
    docs: 1,
    body: interchange(100 + i, 1),
  }));
  await dropFiles({ root: setup.root, inbound: setup.folders.inbound }, files);

  // Moves the clock 20 s whenever the twin has been idle for 300 ms, until every file is sent.
  const { search } = worker.runtime.adapters;
  const sent = await waitFor(async () => {
    const window = { from: '2000-01-01T00:00:00.000Z', to: '2200-01-01T00:00:00.000Z' };
    const page = await search.query(TENANT, { kind: 'file', direction: 'out', ...window }, {});
    const outs = await Promise.all(page.items.map((d) => tracking.getArtifact(TENANT, d.id)));
    if (outs.length === FILES && outs.every((a) => a?.stage === 'sent' && a.status === 'ok')) {
      return outs.flatMap((a) => (a === null ? [] : [a]));
    }
    if (inFlight === 0 && Date.now() - lastActivity > 300) {
      clock.offsetMs += 20_000;
      lastActivity = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    return undefined;
  }, 120_000);

  for (const file of sent) {
    const events: ArtifactEvent[] = (await tracking.listEvents(TENANT, file.id)).items;
    const retries = events.filter((e) => e.level === 'warn' && e.data?.retryAt !== undefined);
    // The backoff schedule: each wait from the failure to its retry is the schedule's next step.
    expect(
      retries.map((e) => (Date.parse(String(e.data?.retryAt)) - Date.parse(e.at)) / 1000),
    ).toEqual(EXPECTED_WAITS);
    expect(retries.map((e) => e.data?.failures)).toEqual([1, 2, 3]);
    expect(events.filter((e) => e.code === SENT_EVENT_CODE)).toHaveLength(1);
  }
  // Every file reached the twin once, after it recovered; no job was dead-lettered.
  const names = await received();
  expect(names).toHaveLength(FILES);
  expect(new Set(names).size).toBe(FILES);
  expect(queue).toBeInstanceOf(MemoryJobQueue);
  for (const q of ['ingest', 'process', 'flush', 'deliver', 'large'] as const) {
    expect((queue as MemoryJobQueue).deadLetters(q)).toEqual([]);
  }
}

describe('chaos: slow and flaky twins (WP-608b)', () => {
  it('AC4 NFR-02 REQ-ENG-006 an http-out twin that drops connections, then answers 503, then answers slowly gets every file once, on the backoff schedule', async () => {
    const bodies: string[] = [];
    let server: Server | undefined;
    await runAgainst(
      async (clock) => {
        const mode = faultSchedule(clock);
        server = createServer((req, res) => {
          void busy(async () => {
            const now = mode();
            if (now === 'drop') {
              req.socket.destroy();
              return;
            }
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            if (now === 'refuse') {
              res.writeHead(503).end();
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 300));
            bodies.push(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(200).end();
          });
        });
        await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
        onTestFinished(() => new Promise<void>((resolve) => server?.close(() => resolve())));
        const { port } = server.address() as AddressInfo;
        return {
          channel: {
            type: 'http-out',
            settings: {
              url: `http://127.0.0.1:${port}/inbound`,
              maxRetries: 0,
              timeoutSeconds: 10,
            } as CompiledChannel['settings'],
          },
        };
      },
      async () =>
        bodies.map(
          (b) => (JSON.parse(b) as { header: { orderNumber: string } }).header.orderNumber,
        ),
    );
  }, 180_000);

  describe('sftp', () => {
    const USER = 'spur';
    const PASSWORD = 'int-test-sftp-password';
    let container: StartedTestContainer;
    let hostKeys: string[];
    const exec = async (command: string) => {
      const result = await container.exec(['sh', '-c', command]);
      if (result.exitCode !== 0) throw new Error(`exec failed: ${command}`);
      return result.output;
    };

    beforeAll(async () => {
      const compose = readFileSync(
        new URL('../../../../docker/compose.yaml', import.meta.url),
        'utf8',
      );
      const image = /^ {2}sftp:\n {4}image: (\S+)$/m.exec(compose)?.[1] ?? 'missing';
      container = await new GenericContainer(image)
        .withCommand([`${USER}:${PASSWORD}:1001::upload`])
        .withExposedPorts(22)
        .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
        .start();
      const prints = await exec(
        'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
      );
      hostKeys = [...prints.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
      await exec(`mkdir -p /home/${USER}/upload/out && chown -R 1001 /home/${USER}/upload`);
    });
    afterAll(async () => {
      await container?.stop();
    });

    it('AC4 NFR-02 REQ-ENG-006 an sftp twin behind a proxy that drops connections, then answers slowly, gets every file once, on the backoff schedule', async () => {
      await runAgainst(
        async (clock) => {
          const mode = faultSchedule(clock);
          const sockets = new Set<Socket>();
          // The proxy: a dropped connection is closed at once; a slow one waits 20 ms per chunk.
          const proxy = createTcpServer((client) => {
            sockets.add(client);
            if (mode() !== 'slow') {
              client.destroy();
              lastActivity = Date.now();
              return;
            }
            void busy(
              () =>
                new Promise<void>((resolve) => {
                  const upstream = connect(container.getMappedPort(22), container.getHost());
                  sockets.add(upstream);
                  const pipe = (from: Socket, to: Socket) =>
                    from.on('data', (chunk) => {
                      from.pause();
                      setTimeout(() => {
                        to.write(chunk);
                        from.resume();
                      }, 20);
                    });
                  pipe(client, upstream);
                  pipe(upstream, client);
                  const end = () => {
                    client.destroy();
                    upstream.destroy();
                    resolve();
                  };
                  for (const s of [client, upstream]) s.on('close', end).on('error', end);
                }),
            );
          });
          await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
          onTestFinished(
            () =>
              new Promise<void>((resolve) => {
                for (const s of sockets) s.destroy();
                proxy.close(() => resolve());
              }),
          );
          return {
            channel: {
              type: 'sftp',
              settings: {
                host: '127.0.0.1',
                port: (proxy.address() as AddressInfo).port,
                username: USER,
                hostKeys,
                outboundPath: '/upload/out',
              } as CompiledChannel['settings'],
            },
            secret: { password: PASSWORD },
          };
        },
        async () =>
          (await exec(`ls -1 /home/${USER}/upload/out`))
            .split('\n')
            .map((n) => n.trim())
            .filter((n) => n !== '' && !n.startsWith('.')),
      );
    }, 240_000);
  });
});
