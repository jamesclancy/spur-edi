import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { SpurError } from '@spur/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ExpectedSource, fetchSources, sha256 } from '../src/index.ts';
import { buildZip, config, fixtureSourceBytes, tempDir } from './helpers.ts';

// A local test server stands in for unece.org (never contacted by tests), on a random port.
const routes = new Map<string, { status: number; body: Uint8Array; type: string }>();
let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    const route = routes.get(req.url ?? '');
    res.writeHead(route?.status ?? 404, { 'content-type': route?.type ?? 'text/plain' });
    res.end(route?.body ?? 'not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const files = fixtureSourceBytes();
const expected: ExpectedSource[] = [...files].map(([name, bytes]) => ({
  name,
  sha256: sha256(bytes),
  required: name !== 'README.TXT',
}));
/** The release archive: the top-level source files in a `d96a/` folder. */
const archive = (edit: (name: string, bytes: Uint8Array) => Uint8Array = (_, b) => b): Uint8Array =>
  buildZip([...files].map(([name, bytes]) => ({ name: `d96a/${name}`, data: edit(name, bytes) })));

const serve = (
  path: string,
  status: number,
  body: Uint8Array | string,
  type = 'application/zip',
): string => {
  routes.set(path, {
    status,
    body: typeof body === 'string' ? new TextEncoder().encode(body) : body,
    type,
  });
  return `${base}${path}`;
};

const run = (url: string, cacheDir = tempDir('cache')) =>
  fetchSources({ config, cacheDir, expected, downloads: [{ url, name: 'd96a.zip' }] });

const rejection = async (promise: Promise<unknown>): Promise<SpurError> => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SpurError);
  return error as SpurError;
};

describe('AC9 fetch script', () => {
  it('WP-111 AC9 downloads, unpacks and verifies the source files into the cache', async () => {
    const cacheDir = tempDir('cache');
    const sources = await run(serve('/ok.zip', 200, archive()), cacheDir);
    expect(sources.map((s) => s.name).sort()).toEqual([...files.keys()].sort());
    for (const [name, bytes] of files)
      expect(readFileSync(join(cacheDir, name)).equals(bytes)).toBe(true);
  });

  it('WP-920 REVIEW-2 the files carry what the downloads spent from the archive budget', async () => {
    // importPack's `sources` then starts the tree's budget here, not from zero.
    const sources = await run(serve('/spent.zip', 200, archive()));
    const bytes = [...files.values()].reduce((sum, b) => sum + b.length, 0);
    for (const source of sources) expect(source.spent).toEqual({ bytes, members: files.size });
  });

  it('WP-111 AC9 refuses a downloaded file whose SHA-256 differs from the manifest', async () => {
    const cacheDir = tempDir('cache');
    const tampered = archive((name, bytes) =>
      name === 'TRSD.ZIP' ? Uint8Array.of(...bytes, 0) : bytes,
    );
    const error = await rejection(run(serve('/tampered.zip', 200, tampered), cacheDir));
    expect(error.code).toBe('CONFLICT');
    expect(error.message).toMatch(/refusing the download: .*TRSD.ZIP has SHA-256 [0-9a-f]{64}/);
    expect(error.message).toContain('--source <folder>');
    expect(existsSync(cacheDir)).toBe(false);
  });

  it('WP-111 AC9 a 403 challenge page fails with a message pointing to --source', async () => {
    const url = serve('/challenge.zip', 403, '<html>Just a moment...</html>', 'text/html');
    const cacheDir = tempDir('cache');
    const error = await rejection(run(url, cacheDir));
    expect(existsSync(cacheDir)).toBe(false);
    expect(error.code).toBe('CHANNEL_REJECTED');
    expect(error.message).toContain(`download of ${url} failed with HTTP 403`);
    expect(error.message).toContain('run import -- --release D96A --source <folder>');
  });

  it('WP-111 AC9 a page that is not a ZIP archive, or lacks files, also points to --source', async () => {
    const page = await rejection(
      run(serve('/page.zip', 200, '<html>challenge</html>'.padEnd(80), 'text/html')),
    );
    expect(page.message).toMatch(/did not return a ZIP archive .*--source <folder>/);
    const partial = buildZip([{ name: 'TRSD.ZIP', data: files.get('TRSD.ZIP') as Uint8Array }]);
    const missing = await rejection(run(serve('/partial.zip', 200, partial)));
    expect(missing.message).toMatch(/PART4_D.ZIP is missing.*--source <folder>/);
  });

  it('WP-111 AC9 a network failure and a missing manifest fail with the --source hint', async () => {
    const unreachable = await rejection(
      fetchSources({
        config,
        cacheDir: tempDir('cache'),
        expected,
        fetcher: () => Promise.reject(new Error('connect ECONNREFUSED')),
      }),
    );
    expect(unreachable.code).toBe('CHANNEL_UNREACHABLE');
    expect(unreachable.message).toContain('--source <folder>');
    const unverifiable = await rejection(
      fetchSources({ config, cacheDir: tempDir('cache'), expected: undefined }),
    );
    expect(unverifiable.code).toBe('CONFIG_INVALID');
    expect(unverifiable.message).toMatch(/cannot be verified.*--source <folder>/);
  });
});
