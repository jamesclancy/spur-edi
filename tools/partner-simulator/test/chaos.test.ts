import { connect, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { invoicD96a } from '../src/documents.ts';
import {
  DEFAULT_SEPARATORS,
  edifactShapeProblems,
  parseEdifact,
  sniffEdifact,
} from '../src/edifact.ts';
import { startFaultProxy } from '../src/fault-proxy.ts';
import { chaosDocuments, runChaos } from '../src/personas/chaos.ts';
import { SeededRandom } from '../src/random.ts';
import { localFolder } from '../src/remote.ts';
import { chaos, onCleanup, tcpFileServer, tcpFolder, tempDir, testContext } from './helpers.ts';

/** A context whose SFTP is a TCP file server, so uploads cross the real fault proxy. */
async function tcpContext(root: string) {
  const store = join(root, 'sftp');
  const { port } = await tcpFileServer(store);
  return testContext(root, {
    sftp: { host: '127.0.0.1', port, username: 'u', password: 'test-only' },
    openSftp: async (endpoint) => tcpFolder(endpoint, store),
  });
}

const spurInvoice = () =>
  invoicD96a(
    new SeededRandom('spur'),
    { id: 'SPUR', qualifier: 'ZZ' },
    { id: 'CHAOS', qualifier: 'ZZ' },
  );

describe('Chaos Partner (AC5)', () => {
  it('AC5 produces a file with non-default separators, a duplicate file and a reused control number', async () => {
    const root = await tempDir();
    const p = chaos({
      scenarios: ['non-default-separators', 'duplicate-file', 'reused-control-number'],
    });
    const ctx = await tcpContext(root);
    const uploads: string[] = [];
    const openSftp = ctx.openSftp;
    ctx.openSftp = async (e) => {
      const folder = await openSftp(e);
      return {
        ...folder,
        put: async (d, n, b) => {
          uploads.push(n);
          await folder.put(d, n, b);
        },
      };
    };
    const results = await runChaos(p, ctx);
    expect(results.map((r) => [r.scenario, r.sent, r.mismatches])).toEqual([
      ['non-default-separators', 1, []],
      ['duplicate-file', 2, []],
      ['reused-control-number', 2, []],
    ]);
    const docs = chaosDocuments(p, ctx.seed);
    expect(uploads).toEqual([
      docs.separators.name,
      docs.duplicate.name,
      docs.duplicate.name,
      docs.reused[0]?.name,
      docs.reused[1]?.name,
    ]);
    const folder = localFolder(join(root, 'sftp'));
    const sepText = (await folder.get(p.channel.uploadDir, docs.separators.name)).toString(
      'latin1',
    );
    expect(parseEdifact(sepText)?.separators).not.toEqual(DEFAULT_SEPARATORS);
    expect(edifactShapeProblems(sepText)).toEqual([]);
    const refs = await Promise.all(
      docs.reused.map(
        async (d) => sniffEdifact((await folder.get(p.channel.uploadDir, d.name)).toString())?.ref,
      ),
    );
    expect(refs[0]).toBe(refs[1]);
  });

  it('AC5 sends a late acknowledgement after the configured delay and a rejecting one', async () => {
    const root = await tempDir();
    const p = chaos({
      scenarios: ['late-ack', 'rejecting-ack'],
      faults: { ...chaos().faults, ackDelaySeconds: 0.3 },
    });
    const ctx = await tcpContext(root);
    const folder = localFolder(join(root, 'sftp'));
    const invoice = spurInvoice();
    await folder.put(p.channel.returnDir, invoice.name, Buffer.from(invoice.text));
    const results = await runChaos(p, ctx);
    expect(results.map((r) => [r.scenario, r.sent, r.mismatches])).toEqual([
      ['late-ack', 1, []],
      ['rejecting-ack', 1, []],
    ]);
    expect(results[0]?.durationMs).toBeGreaterThanOrEqual(300);
    const acks = await folder.list(p.channel.uploadDir);
    const sniffed = await Promise.all(
      acks.map(async (n) => sniffEdifact((await folder.get(p.channel.uploadDir, n)).toString())),
    );
    expect(sniffed.map((e) => e?.acknowledgements)).toEqual([
      [{ ref: invoice.ref, action: '7' }],
      [{ ref: invoice.ref, action: '4' }],
    ]);
    expect(sniffed.every((e) => e?.recipient === 'SPUR' && e.messageTypes[0] === 'CONTRL')).toBe(
      true,
    );
  });

  it('AC5 reports nothing to acknowledge when Spur sent nothing', async () => {
    const ctx = await tcpContext(await tempDir());
    const [result] = await runChaos(chaos({ scenarios: ['rejecting-ack'] }), ctx);
    expect(result?.mismatches).toEqual(['nothing to acknowledge']);
  });

  it('AC5 runs SFTP sessions through the fault proxy with added latency and a dropped connection', async () => {
    const root = await tempDir();
    const p = chaos({ scenarios: ['slow-sftp', 'flaky-sftp'] });
    const ctx = await tcpContext(root);
    let proxies = 0;
    const start = ctx.startProxy;
    ctx.startProxy = async (o) => {
      proxies += 1;
      return start(o);
    };
    const results = await runChaos(p, ctx);
    expect(results.map((r) => [r.scenario, r.sent, r.mismatches])).toEqual([
      ['slow-sftp', 1, []],
      ['flaky-sftp', 1, []],
    ]);
    expect(proxies).toBe(2);
    expect(results[0]?.durationMs).toBeGreaterThanOrEqual(p.faults.latencyMs);
    const docs = chaosDocuments(p, ctx.seed);
    expect(docs.flaky.text.length).toBeGreaterThan(p.faults.dropAfterBytes);
    const stored = await localFolder(join(root, 'sftp')).get(p.channel.uploadDir, docs.flaky.name);
    expect(stored.toString('latin1')).toBe(docs.flaky.text);
  });

  it('AC5 reports a fault that could not be produced and SFTP that cannot be reached', async () => {
    const root = await tempDir();
    // The flaky file is smaller than the drop threshold, so nothing drops.
    const p = chaos({
      scenarios: ['flaky-sftp'],
      faults: { ...chaos().faults, dropAfterBytes: 10_000_000 },
    });
    expect((await runChaos(p, await tcpContext(root)))[0]?.mismatches).toEqual([
      'fault not produced',
    ]);
    const down = testContext(root, { openSftp: () => Promise.reject(new Error('refused')) });
    const all = chaos();
    const results = await runChaos(all, down);
    expect(results.map((r) => r.mismatches)).toEqual(
      all.scenarios.map(() => ['sftp upload failed']),
    );
    const readOnly = testContext(root, {
      openSftp: async () => ({
        ...localFolder(root),
        put: () => Promise.reject(new Error('denied')),
      }),
    });
    const invoice = spurInvoice();
    await localFolder(join(root, 'sftp')).put(
      all.channel.returnDir,
      invoice.name,
      Buffer.from(invoice.text),
    );
    const failing = await runChaos(
      chaos({ scenarios: ['non-default-separators', 'duplicate-file', 'reused-control-number'] }),
      readOnly,
    );
    expect(failing.map((r) => r.mismatches)).toEqual([
      ['sftp upload failed'],
      ['sftp upload failed'],
      ['sftp upload failed'],
    ]);
  });
});

/** An echo server, to see what the proxy lets through and when. */
async function echoServer() {
  const server = createServer((s) => {
    s.on('data', (d) => s.write(d));
    s.on('end', () => s.end());
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  onCleanup(() => new Promise((r) => server.close(() => r())));
  const address = server.address();
  return typeof address === 'object' && address ? address.port : 0;
}

function roundTrip(
  port: number,
  payload: Buffer,
): Promise<{ echoed: number; ms: number; dropped: boolean }> {
  return new Promise((resolve) => {
    const start = performance.now();
    const socket: Socket = connect(port, '127.0.0.1');
    let echoed = 0;
    let dropped = false;
    socket.on('data', (d: Buffer) => {
      echoed += d.length;
      if (echoed >= payload.length) socket.end();
    });
    socket.on('error', () => {
      dropped = true;
    });
    socket.on('close', () => resolve({ echoed, ms: performance.now() - start, dropped }));
    socket.write(payload);
  });
}

describe('fault proxy (AC5)', () => {
  it('AC5 passes traffic through unchanged without faults', async () => {
    const target = await echoServer();
    const proxy = await startFaultProxy({ target: { host: '127.0.0.1', port: target }, plan: {} });
    onCleanup(() => proxy.close());
    const r = await roundTrip(proxy.port, Buffer.alloc(10_000, 1));
    expect(r).toMatchObject({ echoed: 10_000, dropped: false });
    expect(proxy.connections).toBe(1);
  });

  it('AC5 adds latency per direction and caps bandwidth', async () => {
    const target = await echoServer();
    const proxy = await startFaultProxy({
      target: { host: '127.0.0.1', port: target },
      plan: { latencyMs: 100, bytesPerSecond: 100_000 },
    });
    onCleanup(() => proxy.close());
    const r = await roundTrip(proxy.port, Buffer.alloc(30_000, 2));
    expect(r.echoed).toBe(30_000);
    // 100 ms each way, plus 30 KB at 100 KB/s each way.
    expect(r.ms).toBeGreaterThanOrEqual(450);
  });

  it('AC5 drops a connection mid-transfer, per connection plan', async () => {
    const target = await echoServer();
    const proxy = await startFaultProxy({
      target: { host: '127.0.0.1', port: target },
      plan: (n) => (n === 0 ? { dropAfterBytes: 1000 } : {}),
    });
    onCleanup(() => proxy.close());
    const first = await roundTrip(proxy.port, Buffer.alloc(50_000, 3));
    expect(first.echoed).toBeLessThan(50_000);
    expect(proxy.dropped).toBe(1);
    const second = await roundTrip(proxy.port, Buffer.alloc(50_000, 3));
    expect(second).toMatchObject({ echoed: 50_000, dropped: false });
    expect(proxy.connections).toBe(2);
  });

  it('AC5 closes the client when the target refuses', async () => {
    const proxy = await startFaultProxy({
      target: { host: '127.0.0.1', port: 1 },
      plan: { latencyMs: 5 },
    });
    const r = await roundTrip(proxy.port, Buffer.from('hello'));
    expect(r.echoed).toBe(0);
    await proxy.close();
  });
});
