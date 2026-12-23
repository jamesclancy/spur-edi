import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { TransferClient } from '@aws-sdk/client-transfer';
import { ChannelFailure, toChannelError } from '@spur/channels';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AwsAs2TransferTransport, AwsS3ChannelClient } from '../src/index.ts';
import { type StallServer, startStallServer } from './stall-server.ts';

// WP-411: the real SDK clients against an HTTP server that stalls and counts requests.

// Placeholders, not secrets.
const credentials = { accessKeyId: 'testaccesskey', secretAccessKey: 'test-secret-key-1234' };
const HINTS = { tenantId: 't', artifactId: 'a', filename: 'INVOIC_1.edi', mdnExpected: true };
/** Longer than the SDK's first two retry delays together. */
const RETRY_WINDOW_MS = 500;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve(options?: Parameters<typeof startStallServer>[0]): Promise<StallServer> {
  const server = await startStallServer(options);
  cleanups.push(() => server.close());
  return server;
}

function s3Client(server: StallServer): AwsS3ChannelClient {
  const client = new AwsS3ChannelClient({
    region: 'us-east-1',
    endpoint: server.endpoint,
    forcePathStyle: true,
    credentials,
  });
  cleanups.push(() => client.destroy());
  return client;
}

function as2Transport(server: StallServer): AwsAs2TransferTransport {
  const client = new TransferClient({
    region: 'us-east-1',
    endpoint: server.endpoint,
    credentials,
    maxAttempts: 3,
  });
  cleanups.push(() => client.destroy());
  return new AwsAs2TransferTransport({ bucket: 'payloads', client });
}

/** A body that delivers `first` bytes and then nothing more. */
function stallingBody(first: number): Readable {
  let sent = false;
  const body = new Readable({
    read() {
      if (!sent) this.push(Buffer.alloc(first, 'x'));
      sent = true;
    },
  });
  cleanups.push(() => body.destroy());
  return body;
}

/** Aborts, then expects the send timeout within a second and a closed connection. */
async function expectStopped(
  controller: AbortController,
  work: Promise<unknown>,
  server: StallServer,
): Promise<void> {
  const settled = work.catch((error: unknown) => error);
  const abortedAt = performance.now();
  controller.abort(new DOMException('lease ends', 'TimeoutError'));
  const error = await settled;
  expect(performance.now() - abortedAt).toBeLessThan(1_000);
  expect(error).toBeInstanceOf(ChannelFailure);
  expect(toChannelError(error)).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
  await vi.waitFor(() => expect(server.openSockets()).toBe(0));
}

describe('S3 put under a stop signal (WP-411)', () => {
  it('REQ-ENG-006 AC1 an abort part way rejects within a second and closes the connection', async () => {
    const server = await serve();
    const controller = new AbortController();
    const work = s3Client(server).put('b', 'k', stallingBody(1_000), 5_000, controller.signal);
    await vi.waitFor(() => expect(server.received).toBe(1_000));
    await expectStopped(controller, work, server);
    expect(server.requests).toBe(1);
  });

  it('REQ-ENG-006 AC1 an abort while a large put waits for 100-continue stops it too', async () => {
    const server = await serve({ withholdContinue: true });
    const controller = new AbortController();
    const size = 8 * 1024 * 1024;
    const work = s3Client(server).put('b', 'k', stallingBody(1_000), size, controller.signal);
    await vi.waitFor(() => expect(server.requests).toBe(1));
    await expectStopped(controller, work, server);
    expect(server.received).toBe(0);
  });

  it('REQ-ENG-003 AC3 a signal that has already aborted sends no request', async () => {
    const server = await serve();
    const put = s3Client(server).put('b', 'k', stallingBody(1), 5, AbortSignal.abort());
    await expect(put).rejects.toMatchObject({ kind: 'timeout' });
    expect(server.connections).toBe(0);
  });

  it.each([
    ['no signal', undefined],
    ['a signal that never aborts', new AbortController().signal],
  ])(
    'REQ-CH-001 AC4 with %s the put completes and failures keep their class',
    async (_, signal) => {
      let status = 200;
      const server = await serve({ reply: (_req, res) => res.writeHead(status).end() });
      const client = s3Client(server);
      await client.put('b', 'k', Readable.from([Buffer.from('hello')]), 5, signal);
      expect(server).toMatchObject({ requests: 1, received: 5 });
      status = 403;
      await expect(
        client.put('b', 'k', Readable.from([Buffer.from('hello')]), 5, signal),
      ).rejects.toMatchObject({ kind: 'auth' });
    },
  );
});

describe('AS2 startSend under a stop signal (WP-411)', () => {
  it('REQ-ENG-003 AC2 an abort before AWS answers cancels the request, without a retry', async () => {
    const server = await serve();
    const controller = new AbortController();
    const work = as2Transport(server).startSend('c-1', 'out/k', HINTS, controller.signal);
    await vi.waitFor(() => expect(server.requests).toBe(1));
    await expectStopped(controller, work, server);
    await sleep(RETRY_WINDOW_MS);
    expect(server).toMatchObject({ requests: 1, connections: 1 });
  });

  it('REQ-ENG-003 AC3 a signal that has already aborted sends no request', async () => {
    const server = await serve();
    const start = as2Transport(server).startSend('c-1', 'out/k', HINTS, AbortSignal.abort());
    await expect(start).rejects.toMatchObject({ kind: 'timeout' });
    expect(server.connections).toBe(0);
  });

  it.each([
    ['no signal', undefined],
    ['a signal that never aborts', new AbortController().signal],
  ])(
    'REQ-CH-001 AC4 with %s the SDK still retries and returns the transfer id',
    async (_, signal) => {
      const server = await serve({
        reply: (_req, res) => {
          if (server.requests === 1) res.writeHead(503).end();
          else res.end(JSON.stringify({ TransferId: 'transfer-1' }));
        },
      });
      const start = as2Transport(server).startSend('c-1', 'out/k', HINTS, signal);
      await expect(start).resolves.toBe('transfer-1');
      expect(server.requests).toBe(2);
    },
  );
});
