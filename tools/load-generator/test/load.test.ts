import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { main, openTarget, USAGE } from '../src/cli.ts';
import { parseLoadOptions } from '../src/config.ts';
import { fileSetDigest, loadFile, partnerId } from '../src/files.ts';
import { formatLoadReport, plannedFiles, runLoad } from '../src/run.ts';
import { dueAt, percentile } from '../src/schedule.ts';
import { folderTarget } from '../src/targets/folder.ts';
import { httpTarget } from '../src/targets/http.ts';
import { s3Target, signS3Put } from '../src/targets/s3.ts';
import type { LoadTarget } from '../src/targets/types.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'spur-load-test-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const realDeps = (target: LoadTarget) => ({
  target,
  now: () => performance.now(),
  sleep: (ms: number) => sleep(ms),
});

/** Every file in a folder (not the staging folder) with its bytes, sorted by name. */
async function folderContents(dir: string): Promise<{ name: string; bytes: Buffer }[]> {
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort();
  return Promise.all(names.map(async (name) => ({ name, bytes: await readFile(join(dir, name)) })));
}

async function server(handler: (req: IncomingMessage, body: Buffer) => number) {
  const seen: { url: string; headers: IncomingMessage['headers']; body: Buffer }[] = [];
  const s = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({ url: req.url ?? '', headers: req.headers, body });
      res.statusCode = handler(req, body);
      res.end();
    });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => new Promise((r) => s.close(() => r())));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen };
}

describe('load generator (AC8, NFR-02 local)', () => {
  it('AC8 sends to the folder twin at the configured rate within 10% and reports latency percentiles', async () => {
    const dir = await tempDir();
    const o = parseLoadOptions({
      channel: 'folder',
      folder: dir,
      rate: 50,
      duration: 3,
      partners: 7,
    });
    const report = await runLoad(o, realDeps(await folderTarget(dir)));
    expect(report).toMatchObject({ filesPlanned: 150, filesSent: 150, errors: 0, partners: 7 });
    expect(Math.abs(report.achievedRate - 50) / 50).toBeLessThanOrEqual(0.1);
    expect(report.elapsedSeconds).toBeGreaterThanOrEqual(3);
    expect(report.latencyMs.p50).toBeGreaterThan(0);
    expect(report.latencyMs.p50).toBeLessThanOrEqual(report.latencyMs.p95);
    expect(report.latencyMs.p95).toBeLessThanOrEqual(report.latencyMs.p99);
    expect(report.latencyMs.p99).toBeLessThanOrEqual(report.latencyMs.max);
    const files = await folderContents(dir);
    expect(files).toHaveLength(150);
    expect(new Set(files.map((f) => f.name.slice(0, 9))).size).toBe(7);
    expect(formatLoadReport(report)).toContain('send latency ms: p50');
  });

  it('AC8 two runs with one seed send the same file set; another seed sends another', async () => {
    const [a, b, c] = [await tempDir(), await tempDir(), await tempDir()];
    const run = async (dir: string, seed: string) =>
      runLoad(
        parseLoadOptions({ channel: 'folder', folder: dir, rate: 200, duration: 0.2, seed }),
        realDeps(await folderTarget(dir)),
      );
    const [ra, rb, rc] = [await run(a, 's1'), await run(b, 's1'), await run(c, 's2')];
    expect(await folderContents(a)).toEqual(await folderContents(b));
    expect(ra.fileSetSha256).toBe(rb.fileSetSha256);
    expect(fileSetDigest(await folderContents(a))).not.toBe(fileSetDigest(await folderContents(c)));
    expect(rc.fileSetSha256).not.toBe(ra.fileSetSha256);
  });

  it('AC8 burst mode sends whole bursts at once, with the same average rate', async () => {
    expect([0, 9, 10, 25].map((i) => dueAt(i, 50, 'burst', 10))).toEqual([0, 0, 200, 400]);
    expect([0, 1, 50].map((i) => dueAt(i, 50, 'steady', 10))).toEqual([0, 20, 1000]);
    const dir = await tempDir();
    const report = await runLoad(
      parseLoadOptions({
        channel: 'folder',
        folder: dir,
        rate: 100,
        duration: 1,
        mode: 'burst',
        burstSize: 25,
      }),
      realDeps(await folderTarget(dir)),
    );
    expect(report).toMatchObject({ filesSent: 100, mode: 'burst' });
    expect(Math.abs(report.achievedRate - 100) / 100).toBeLessThanOrEqual(0.1);
  });

  it('AC8 counts send errors, holds at most max-in-flight sends, and reports a slow twin', async () => {
    let active = 0;
    let peak = 0;
    let calls = 0;
    const slow: LoadTarget = {
      async send() {
        calls += 1;
        const call = calls;
        active += 1;
        peak = Math.max(peak, active);
        await sleep(30);
        active -= 1;
        if (call % 4 === 0) throw new Error('twin refused');
      },
      close: async () => undefined,
    };
    const o = parseLoadOptions({
      channel: 'folder',
      folder: '/unused',
      rate: 1000,
      duration: 0.04,
      maxInFlight: 3,
    });
    const report = await runLoad(o, realDeps(slow));
    expect(peak).toBe(3);
    expect(report).toMatchObject({ filesPlanned: 40, filesSent: 30, errors: 10 });
    // 40 files, 3 at a time, 30 ms each: far slower than the target.
    expect(report.achievedRate).toBeLessThan(500);
  });

  it('AC8 files are synthetic EDIFACT from N partners, deterministic per seed', () => {
    const f = loadFile('x', 12, 5, 2);
    expect(f.partner).toBe(2);
    expect(f.name).toMatch(/^LOADP0002-0000012-\d{9}\.edi$/);
    const text = f.bytes.toString('latin1');
    expect(text).toMatch(/^UNA:\+\.\? 'UNB\+UNOC:3\+LOADP0002:ZZ\+SPUR:ZZ\+/);
    expect(text).toContain("UNT+11+1'");
    expect(text).toContain("NAD+BY+LOADP0002::9'NAD+SU+SPUR::9'");
    expect(text.endsWith(`UNZ+1+${f.name.slice(18, 27)}'`)).toBe(true);
    expect(loadFile('x', 12, 5, 2)).toEqual(f);
    expect(partnerId(42)).toBe('LOADP0042');
    expect(
      plannedFiles(parseLoadOptions({ channel: 'folder', folder: '/x', rate: 0.1, duration: 1 })),
    ).toHaveLength(1);
  });

  it('AC8 percentiles use the nearest rank', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect([50, 95, 99, 100].map((p) => percentile(values, p))).toEqual([50, 95, 99, 100]);
    expect(percentile([], 50)).toBe(0);
    expect(percentile([7], 1)).toBe(7);
  });

  it('AC8 sends through the http-in twin and reports a refusal as an error', async () => {
    let n = 0;
    const s = await server(() => (++n === 2 ? 500 : 202));
    const target = httpTarget(`${s.url}/inbound/t/c`, { apiKey: 'test-only-key' });
    await target.send('a.edi', Buffer.from('x'));
    await expect(target.send('b.edi', Buffer.from('y'))).rejects.toThrow('http-in answered 500');
    expect(s.seen[0]).toMatchObject({ url: '/inbound/t/c?filename=a.edi' });
    expect(s.seen[0]?.headers['x-spur-api-key']).toBe('test-only-key');
    expect(s.seen[0]?.headers['idempotency-key']).toBe('a.edi');
    await target.close();
    await expect(httpTarget(s.url).send('c', Buffer.from('z'))).resolves.toBeUndefined();
  });

  it('AC8 sends through the S3 twin with SigV4-signed PUTs', async () => {
    const s = await server((req) =>
      req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ') ? 200 : 403,
    );
    const options = {
      endpoint: `${s.url}/`,
      bucket: 'spur-local-payloads',
      prefix: 'load/',
      region: 'us-east-1',
      accessKeyId: 'devonlyaccesskey',
      secretAccessKey: 'dev-only-secret-key',
      now: () => new Date('2026-12-21T10:00:00.000Z'),
    };
    const target = s3Target(options);
    await target.send('f 1.edi', Buffer.from('payload'));
    expect(s.seen[0]?.url).toBe('/spur-local-payloads/load/f%201.edi');
    expect(s.seen[0]?.headers['x-amz-date']).toBe('20261221T100000Z');
    expect(s.seen[0]?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=devonlyaccesskey\/20261221\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    const again = signS3Put(
      new URL(`${s.url}/spur-local-payloads/load/f%201.edi`),
      Buffer.from('payload'),
      options,
    );
    expect(again.authorization).toBe(s.seen[0]?.headers.authorization);
    const denied = await server(() => 403);
    await expect(
      s3Target({ ...options, endpoint: denied.url }).send('x', Buffer.from('y')),
    ).rejects.toThrow('S3 answered 403');
    await target.close();
  });
});

describe('spur-load CLI', () => {
  const io = (env: Record<string, string> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: {
        env,
        out: (t: string) => out.push(t),
        err: (t: string) => err.push(t),
        now: () => performance.now(),
        wallClock: () => new Date('2026-12-21T10:00:00.000Z'),
        sleep: (ms: number) => sleep(ms),
      },
    };
  };

  it('AC8 a low-rate smoke run against the folder twin prints the report', async () => {
    const dir = await tempDir();
    const run = io();
    expect(
      await main(
        ['--channel', 'folder', '--folder', dir, '--rate', '20', '--duration', '0.5', '--json'],
        run.io,
      ),
    ).toBe(0);
    const report = JSON.parse(run.out.join(''));
    expect(report).toMatchObject({ channel: 'folder', filesSent: 10, errors: 0 });
    const text = io();
    expect(
      await main(
        ['--channel', 'folder', '--folder', dir, '--rate', '20', '--duration', '0.1'],
        text.io,
      ),
    ).toBe(0);
    expect(text.out.join('')).toContain('achieved rate');
  });

  it('usage, bad options, an unreachable twin and send errors', async () => {
    const help = io();
    expect(await main(['--help'], help.io)).toBe(0);
    expect(help.out.join('')).toBe(USAGE);
    expect(await main(['--bogus'], io().io)).toBe(2);
    const bad = io({ SPUR_LOAD_SFTP_PASSWORD: 'secret-value-123' });
    expect(await main(['--channel', 'http'], bad.io)).toBe(2);
    expect(bad.err.join('')).toMatch(/^Invalid load options: url\n/);
    expect(bad.err.join('')).not.toContain('secret-value-123');
    expect(await main(['--channel', 'folder'], io().io)).toBe(2);
    const down = io();
    const refused = { ...down.io, openTarget: () => Promise.reject(new Error('x')) };
    expect(await main(['--channel', 'sftp'], refused)).toBe(2);
    expect(down.err.join('')).toBe('Could not open the sftp twin\n');
    const failing = io();
    const target: LoadTarget = {
      send: () => Promise.reject(new Error('no')),
      close: async () => undefined,
    };
    expect(
      await main(['--channel', 's3', '--rate', '10', '--duration', '0.1'], {
        ...failing.io,
        openTarget: async () => target,
      }),
    ).toBe(1);
  });

  it('settings from the environment reach the targets', async () => {
    const o = parseLoadOptions({ channel: 's3', s3Endpoint: 'http://127.0.0.1:1', partners: '3' });
    expect(o).toMatchObject({ partners: 3, s3Bucket: 'spur-local-payloads', sftpPort: 2222 });
    expect(await openTarget(o, () => new Date())).toHaveProperty('send');
    const http = parseLoadOptions({ channel: 'http', url: 'http://127.0.0.1:1/x', apiKey: 'k' });
    expect(await openTarget(http, () => new Date())).toHaveProperty('send');
    const dir = await tempDir();
    expect(
      await openTarget(parseLoadOptions({ channel: 'folder', folder: dir }), () => new Date()),
    ).toHaveProperty('send');
    await expect(
      openTarget(
        parseLoadOptions({ channel: 'sftp', sftpPort: '1', sftpSessions: '1' }),
        () => new Date(),
      ),
    ).rejects.toThrow('SFTP connection failed');
    const run = io({ SPUR_LOAD_S3_BUCKET: 'other-bucket', SPUR_LOAD_SFTP_DIR: '' });
    let seen: unknown;
    await main(['--channel', 's3', '--rate', '10', '--duration', '0.1'], {
      ...run.io,
      openTarget: async (opts) => {
        seen = opts;
        return { send: async () => undefined, close: async () => undefined };
      },
    });
    expect(seen).toMatchObject({ s3Bucket: 'other-bucket', sftpDir: 'upload/load' });
  });
});
