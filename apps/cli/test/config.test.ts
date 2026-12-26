import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUNDLE_MAX_BYTES, buildBundleArchive, readBundleArchive } from '@spur/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { graphqlEndpoint, persistedBody, secureUrl } from '../src/config/client.ts';
import { CONFIG_USAGE, maskSecrets, WAIT_LIMIT_MS } from '../src/config/command.ts';
import * as documents from '../src/config/documents.ts';
import { type CliIo, runCli } from '../src/main.ts';

// WP-607 unit tests: `spur config` against a fake API (fetch), AC2 to AC8.

const KEY = 'spur_0123456789abcdef_SuperSecretKeyValue';
const SIGNATURE = 'X-Amz-Signature=deadbeefcafe';
const HASH = 'a'.repeat(64);
const dir = mkdtempSync(join(tmpdir(), 'b607-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const committed = JSON.parse(
  readFileSync(new URL('../persisted-documents.json', import.meta.url), 'utf8'),
) as Record<string, string>;
// Written by `pnpm --filter @spur/cli codegen`, which turbo runs before test.
const generated = JSON.parse(
  readFileSync(new URL('../src/gql/persisted-documents.json', import.meta.url), 'utf8'),
) as Record<string, string>;

const EMPTY = {
  partners: [],
  partnerGroups: [],
  envelopeProfiles: [],
  channels: [],
  routes: [],
  rules: [],
  grammars: [],
  mappings: [],
  codeLists: [],
};
const bundle = buildBundleArchive(
  { ...EMPTY, partners: [{ code: 'ACME', name: 'Acme' }] },
  {
    bundleId: '01940000-0000-7000-8000-00000000b607',
    sourceTenant: 'acme',
    sourceEnv: 'test',
    exportedAt: '2026-12-26T09:00:00.000Z',
    scope: 'all',
  },
).bytes;
const bundlePath = join(dir, 'bundle.zip');
writeFileSync(bundlePath, bundle);

interface Sent {
  operationName: string;
  variables: Record<string, unknown>;
  body: Record<string, unknown>;
  authorization: string | null;
}

type Answer = (variables: Record<string, unknown>) => unknown;

/** A fake API: GraphQL answers by operation name, and the presigned URLs. */
function fakeApi(answers: Record<string, Answer>, blob?: (init: RequestInit) => Response) {
  const sent: Sent[] = [];
  const transfers: { method: string; url: string; headers: Headers }[] = [];
  const fetch = async (input: URL, init: RequestInit): Promise<Response> => {
    const url = input.href;
    if (url.startsWith('https://blobs.test/')) {
      transfers.push({ method: init.method ?? 'GET', url, headers: new Headers(init.headers) });
      if (blob !== undefined) return blob(init);
      return init.method === 'PUT'
        ? new Response(null, { status: 200 })
        : new Response(new Uint8Array(bundle));
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const name = String(body.operationName);
    const variables = body.variables as Record<string, unknown>;
    sent.push({
      operationName: name,
      variables,
      body,
      authorization: new Headers(init.headers).get('authorization'),
    });
    const answer = answers[name];
    if (answer === undefined) return Response.json({ errors: [{ message: `no ${name}` }] });
    return Response.json(answer(variables));
  };
  return { fetch, sent, transfers };
}

const ok = {
  CliPartnersByCode: () => ({
    data: { partners: { edges: [{ node: { id: 'p-1', code: 'ACME' } }] } },
  }),
  CliExportConfig: () => ({
    data: {
      exportConfig: {
        bundle: { id: 'b-1', version: 3, downloadUrl: `https://blobs.test/b.zip?${SIGNATURE}` },
        errors: [],
      },
    },
  }),
  CliCreateUpload: () => ({
    data: {
      createUpload: {
        uploadKey: 't/x/uploads/u/bundle.zip',
        url: `https://blobs.test/u?${SIGNATURE}`,
        headers: { 'content-type': 'application/zip' },
      },
    },
  }),
  CliPreviewConfigImport: () => ({
    data: {
      previewConfigImport: {
        diffHash: HASH,
        changes: [
          {
            entityType: 'partners',
            code: 'ACME',
            action: 'CREATE',
            before: null,
            after: { code: 'ACME', settings: { password: 'hunter2', urlSecretRef: 'ref:1' } },
          },
          { entityType: 'channels', code: 'IN', action: 'DELETE', before: {}, after: null },
        ],
      },
    },
  }),
  CliApplyConfigImport: () => ({
    data: { applyConfigImport: { run: { id: 'r-1', status: 'RUNNING' }, errors: [] } },
  }),
  CliRunStatus: () => ({ data: { run: { id: 'r-1', status: 'OK' } } }),
} satisfies Record<string, Answer>;

async function cli(
  argv: string[],
  api = fakeApi(ok),
  env: Record<string, string> = {},
  extra: Partial<CliIo> = {},
) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    cwd: dir,
    env: { SPUR_API_KEY: KEY, SPUR_API_URL: 'https://api.test', ...env },
    fetch: api.fetch,
    pollMs: 1,
    ...extra,
  });
  return { code, stdout, stderr, api };
}

describe('WP-607 AC4 REQ-API-006 persisted documents', () => {
  const docs = Object.values(documents);

  it('AC4 REQ-API-006 the committed manifest is the generated one, so a changed document fails', () => {
    expect(committed).toEqual(generated);
  });

  it('AC4 REQ-API-006 every CLI operation is in the manifest, keyed by the SHA-256 of its text', () => {
    expect(Object.keys(committed)).toHaveLength(docs.length);
    for (const doc of docs) {
      const hash = String(doc.__meta__?.hash);
      const text = committed[hash];
      expect(text).toBeDefined();
      expect(hash).toBe(`sha256:${createHash('sha256').update(String(text)).digest('hex')}`);
    }
  });

  it('AC4 REQ-API-006 every request pull, diff and push send is a hash only, from the manifest', async () => {
    const api = fakeApi(ok);
    await cli(['config', 'pull', '--partner', 'ACME', '--out', 'p.zip'], api);
    await cli(['config', 'diff', 'bundle.zip'], api);
    await cli(['config', 'push', 'bundle.zip', '--expect-hash', HASH], api);
    expect(new Set(api.sent.map((s) => s.operationName))).toEqual(new Set(Object.keys(ok)));
    for (const { body, authorization } of api.sent) {
      expect(Object.keys(body).sort()).toEqual(['documentId', 'operationName', 'variables']);
      expect(committed[String(body.documentId)]).toContain(String(body.operationName));
      expect(authorization).toBe(`Bearer ${KEY}`);
    }
  });

  it('AC4 REQ-API-006 a document without a hash is never sent', () => {
    const bare = { toString: () => 'query Bare { me { user { id } } }', __meta__: {} };
    expect(() => persistedBody(bare as never, {})).toThrow(/no persisted hash/);
  });
});

describe('WP-607 commands against a fake API', () => {
  it('section 6 pull exports, downloads, checks and writes the bundle, resolving partner codes', async () => {
    const { code, stdout, api } = await cli([
      'config',
      'pull',
      '--partner',
      'ACME',
      '--out',
      'pulled.zip',
    ]);
    expect(code).toBe(0);
    expect(api.sent.find((s) => s.operationName === 'CliExportConfig')?.variables).toEqual({
      scope: { partnerIds: ['p-1'] },
    });
    expect(readBundleArchive(readFileSync(join(dir, 'pulled.zip'))).ok).toBe(true);
    expect(stdout).toContain('bundle b-1 version 3 written to');
    expect(stdout).toContain('partners 1');
  });

  it('section 6 pull defaults to --all and refuses an unknown partner code with exit 1', async () => {
    const all = await cli(['config', 'pull', '--out', 'all.zip']);
    expect(all.api.sent.at(-1)?.variables).toEqual({ scope: { all: true } });
    const missing = await cli(['config', 'pull', '--partner', 'NOPE', '--out', 'x.zip']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('NOT_FOUND: No partner has code NOPE');
  });

  it('section 16 diff uploads with the signed headers and prints changes by type and the hash', async () => {
    const { code, stdout, api } = await cli(['config', 'diff', 'bundle.zip']);
    expect(code).toBe(0);
    expect(api.transfers).toHaveLength(1);
    expect(api.transfers[0]?.method).toBe('PUT');
    expect(api.transfers[0]?.headers.get('content-type')).toBe('application/zip');
    expect(stdout).toBe(
      `partners\n  + ACME (create)\nchannels\n  - IN (delete)\n2 changes\ndiff hash: ${HASH}\n`,
    );
  });

  it('AC2 section 16 Q-338 push with a hash that differs exits 1 and never applies', async () => {
    const { code, stderr, api } = await cli([
      'config',
      'push',
      'bundle.zip',
      '--expect-hash',
      'b'.repeat(64),
    ]);
    expect(code).toBe(1);
    expect(stderr).toContain('nothing applied');
    expect(api.sent.map((s) => s.operationName)).not.toContain('CliApplyConfigImport');
  });

  it('AC3 REQ-SEC-005 an API refusal exits 1 with the API error code', async () => {
    const api = fakeApi({
      ...ok,
      CliPreviewConfigImport: () => ({
        errors: [{ message: 'Not allowed', extensions: { code: 'FORBIDDEN' } }],
      }),
    });
    const { code, stderr } = await cli(['config', 'push', 'bundle.zip', '--yes'], api);
    expect(code).toBe(1);
    expect(stderr).toBe('spur config: FORBIDDEN: Not allowed\n');
    expect(api.sent.map((s) => s.operationName)).not.toContain('CliApplyConfigImport');
  });

  it('section 16 a UserError from applyConfigImport exits 1 with its code', async () => {
    const api = fakeApi({
      ...ok,
      CliApplyConfigImport: () => ({
        data: {
          applyConfigImport: {
            run: null,
            errors: [{ field: ['expectedDiffHash'], code: 'CONFLICT', message: 'preview again' }],
          },
        },
      }),
    });
    const { code, stderr } = await cli(['config', 'push', 'bundle.zip', '--yes'], api);
    expect(code).toBe(1);
    expect(stderr).toContain('CONFLICT: preview again (expectedDiffHash)');
  });

  it('REQ-SEC-003 a response that fails validation exits 1 and is not used', async () => {
    const api = fakeApi({
      ...ok,
      CliPreviewConfigImport: () => ({ data: { previewConfigImport: { changes: 'all' } } }),
    });
    const { code, stderr } = await cli(['config', 'diff', 'bundle.zip'], api);
    expect(code).toBe(1);
    expect(stderr).toContain(
      "INTERNAL: The API's CliPreviewConfigImport result is not as expected",
    );
    const html = { fetch: async () => new Response('<html>', { status: 502 }) };
    const bad = await cli(['config', 'diff', 'bundle.zip'], { ...fakeApi(ok), ...html });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('status 502');
  });
});

describe('WP-607 AC8 REQ-API-009 waiting for the import run', () => {
  it('AC8 --no-wait prints the run id and exits 0 once the apply is accepted', async () => {
    const { code, stdout, api } = await cli(['config', 'push', 'bundle.zip', '--yes', '--no-wait']);
    expect(code).toBe(0);
    expect(stdout).toContain('run r-1 accepted');
    expect(api.sent.map((s) => s.operationName)).not.toContain('CliRunStatus');
  });

  it('AC8 without --no-wait it polls the run and reports its final status', async () => {
    const statuses = ['RUNNING', 'OK'];
    const api = fakeApi({
      ...ok,
      CliRunStatus: () => ({ data: { run: { id: 'r-1', status: statuses.shift() } } }),
    });
    const { code, stdout } = await cli(
      ['config', 'push', 'bundle.zip', '--expect-hash', HASH],
      api,
    );
    expect(code).toBe(0);
    expect(api.sent.filter((s) => s.operationName === 'CliRunStatus')).toHaveLength(2);
    expect(stdout).toContain('run r-1 ended ok');
  });

  it('AC8 a run that ends in error exits 1', async () => {
    const api = fakeApi({
      ...ok,
      CliRunStatus: () => ({ data: { run: { id: 'r-1', status: 'ERROR' } } }),
    });
    const { code, stdout } = await cli(['config', 'push', 'bundle.zip', '--yes'], api);
    expect(code).toBe(1);
    expect(stdout).toContain('run r-1 ended error');
  });
});

describe('WP-607 AC6 REQ-SEC-003 output safety', () => {
  it('AC6 no output line carries the API key or a presigned query string', async () => {
    const leaky = fakeApi({
      ...ok,
      CliPreviewConfigImport: () => ({
        errors: [
          {
            message: `bad key ${KEY} for https://blobs.test/u?${SIGNATURE}`,
            extensions: { code: 'UNAUTHENTICATED' },
          },
        ],
      }),
    });
    const runs = [
      await cli(['config', 'pull', '--out', 'safe.zip']),
      await cli(['config', 'diff', 'bundle.zip', '--json']),
      await cli(['config', 'push', 'bundle.zip', '--yes']),
      await cli(['config', 'diff', 'bundle.zip'], leaky),
    ];
    for (const { stdout, stderr } of runs) {
      expect(stdout + stderr).not.toContain(KEY);
      expect(stdout + stderr).not.toContain('deadbeefcafe');
    }
    expect(runs[3]?.stderr).toBe(
      'spur config: UNAUTHENTICATED: bad key [redacted] for https://blobs.test/u?[redacted]\n',
    );
  });

  it('AC6 secret values show as placeholders; secret references stay', async () => {
    const { stdout } = await cli(['config', 'diff', 'bundle.zip', '--json']);
    expect(stdout).not.toContain('hunter2');
    const printed = JSON.parse(stdout) as { changes: { after: unknown }[] };
    expect(printed.changes[0]?.after).toEqual({
      code: 'ACME',
      settings: { password: '[secret]', urlSecretRef: 'ref:1' },
    });
    expect(maskSecrets([{ apiKey: 'x', nested: [{ token: 1 }] }])).toEqual([
      { apiKey: '[secret]', nested: [{ token: '[secret]' }] },
    ]);
  });

  it('AC6 REQ-SEC-003 the key is only sent over https, or http to localhost', () => {
    expect(graphqlEndpoint('https://api.test').href).toBe('https://api.test/graphql');
    expect(graphqlEndpoint('http://127.0.0.1:4000/graphql?x=1').href).toBe(
      'http://127.0.0.1:4000/graphql',
    );
    expect(graphqlEndpoint('http://localhost:4000/').href).toBe('http://localhost:4000/graphql');
    expect(() => secureUrl('http://api.example.com', '--api')).toThrow(/must use https/);
    expect(() => secureUrl('https://u:p@api.test', '--api')).toThrow(/credentials/);
    expect(() => secureUrl('nope', '--api')).toThrow(/not a URL/);
  });

  it('AC6 a plain-http presigned URL from the API is refused, not followed', async () => {
    const api = fakeApi({
      ...ok,
      CliCreateUpload: () => ({
        data: {
          createUpload: { uploadKey: 'k', url: `http://blobs.example/u?${SIGNATURE}`, headers: {} },
        },
      }),
    });
    const { code, stderr } = await cli(['config', 'diff', 'bundle.zip'], api);
    expect(code).toBe(1);
    expect(stderr).toContain('the upload URL must use https');
    expect(api.transfers).toHaveLength(0);
  });
});

describe('WP-607 AC7 usage errors', () => {
  const usage = async (argv: string[], env: Record<string, string> = {}) => {
    const result = await cli(argv, fakeApi(ok), env);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(CONFIG_USAGE);
    expect(result.api.sent).toEqual([]);
    return result.stderr;
  };

  it('AC7 a missing or invalid bundle file exits 2 with usage', async () => {
    expect(await usage(['config', 'diff', 'missing.zip'])).toContain('cannot read');
    writeFileSync(join(dir, 'junk.zip'), 'not a zip');
    expect(await usage(['config', 'diff', 'junk.zip'])).toContain('is not a config bundle');
    expect(await usage(['config', 'push', '--yes'])).toContain('give one bundle file');
  });

  it('AC7 a missing SPUR_API_KEY or API URL exits 2 with usage', async () => {
    expect(await usage(['config', 'diff', 'bundle.zip'], { SPUR_API_KEY: '' })).toContain(
      'set SPUR_API_KEY',
    );
    expect(await usage(['config', 'diff', 'bundle.zip'], { SPUR_API_URL: '' })).toContain(
      'give --api',
    );
    expect(
      await usage(['config', 'diff', 'bundle.zip', '--api', 'http://api.example.com']),
    ).toContain('must use https');
  });

  it('AC7 push with both or neither of --expect-hash and --yes exits 2 with usage', async () => {
    const both = ['config', 'push', 'bundle.zip', '--yes', '--expect-hash', HASH];
    expect(await usage(both)).toContain('exactly one of');
    expect(await usage(['config', 'push', 'bundle.zip'])).toContain('exactly one of');
  });

  it('AC7 unknown commands, stray flags and missing --out exit 2; --help exits 0', async () => {
    expect(await usage(['config', 'apply'])).toContain('unknown command config apply');
    expect(await usage(['config', 'diff', 'bundle.zip', '--yes'])).toContain(
      'does not go with diff',
    );
    expect(await usage(['config', 'pull'])).toContain('--out');
    expect(await usage(['config', 'pull', '--all', '--partner', 'A', '--out', 'x'])).toContain(
      'not both',
    );
    expect(await usage(['config'])).toBe(CONFIG_USAGE);
    expect((await cli(['config', 'push', '--help'])).stdout).toBe(CONFIG_USAGE);
    expect((await cli(['config', '--help'])).code).toBe(0);
  });
});

describe('WP-607 review: redirects are refused (REQ-SEC-003)', () => {
  // A real HTTP server and the real fetch: every route answers with a redirect to a route that
  // would succeed, so following any redirect makes the command pass.
  let base = '';
  const followed: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url ?? '/';
    if (path.startsWith('/moved')) {
      followed.push(path);
      if (path === '/moved/graphql') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(ok.CliCreateUpload()));
        return;
      }
      res.end(path === '/moved/download' ? Buffer.from(bundle) : '');
      return;
    }
    req.resume();
    const to =
      path === '/graphql'
        ? '/moved/graphql'
        : path.startsWith('/put')
          ? '/moved/put'
          : '/moved/download';
    res.writeHead(path.startsWith('/put') ? 307 : 302, { location: `${base}${to}` });
    res.end();
  });
  beforeAll(async () => {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((done) => server.close(done)));

  /** The fake API for GraphQL; presigned URLs go to the redirecting server. */
  const via = (answers: Record<string, Answer>) => {
    const api = fakeApi(answers);
    const fetch = (input: URL, init: RequestInit) =>
      input.origin === base ? globalThis.fetch(input, init) : api.fetch(input, init);
    return { ...api, fetch };
  };

  it('review 1 an API call that is redirected fails with exit 1 and is not followed', async () => {
    const { code, stderr } = await cli(
      ['config', 'diff', 'bundle.zip'],
      {
        ...fakeApi(ok),
        fetch: (input: URL, init: RequestInit) => globalThis.fetch(input, init),
      },
      { SPUR_API_URL: base },
    );
    expect(code).toBe(1);
    expect(stderr).toContain('UNAVAILABLE: The API could not be reached (CliCreateUpload)');
    expect(followed).not.toContain('/moved/graphql');
  });

  it('review 1 a redirected presigned upload fails with exit 1 and is not followed', async () => {
    const api = via({
      ...ok,
      CliCreateUpload: () => ({
        data: { createUpload: { uploadKey: 'k', url: `${base}/put?${SIGNATURE}`, headers: {} } },
      }),
    });
    const { code, stderr } = await cli(['config', 'diff', 'bundle.zip'], api);
    expect(code).toBe(1);
    expect(stderr).toContain('UNAVAILABLE: the upload URL could not be reached');
    expect(followed).not.toContain('/moved/put');
    expect(api.sent.map((s) => s.operationName)).not.toContain('CliPreviewConfigImport');
  });

  it('review 1 a redirected presigned download fails with exit 1 and writes nothing', async () => {
    const api = via({
      ...ok,
      CliExportConfig: () => ({
        data: {
          exportConfig: {
            bundle: { id: 'b', version: 1, downloadUrl: `${base}/get?${SIGNATURE}` },
            errors: [],
          },
        },
      }),
    });
    const { code, stderr } = await cli(['config', 'pull', '--out', 'redirected.zip'], api);
    expect(code).toBe(1);
    expect(stderr).toContain('UNAVAILABLE: the bundle download URL could not be reached');
    expect(followed).not.toContain('/moved/download');
    expect(existsSync(join(dir, 'redirected.zip'))).toBe(false);
  });
});

/**
 * A body of `chunks` 1 MiB chunks (by default 16 MiB past the cap, so a missing cap fails the
 * test instead of hanging it), counting how many were read before it was cancelled.
 */
function endless(chunks = BUNDLE_MAX_BYTES / (1024 * 1024) + 16) {
  const state = { read: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.read >= chunks) {
        controller.close();
        return;
      }
      state.read += 1;
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { body, state };
}

const leftovers = (prefix: string) => readdirSync(dir).filter((f) => f.startsWith(prefix));

describe('WP-607 review: the downloaded bundle', () => {
  it('review 2 a download that is not a valid bundle exits 1 and leaves no file at --out', async () => {
    const api = fakeApi(ok, () => new Response('PK not really a zip'));
    const { code, stderr } = await cli(['config', 'pull', '--out', 'corrupt.zip'], api);
    expect(code).toBe(1);
    expect(stderr).toContain(
      'CONFIG_INVALID: The downloaded bundle: The upload is not a zip archive',
    );
    expect(leftovers('corrupt.zip')).toEqual([]);
  });

  it('review 2 a bundle whose checksum does not match its manifest is never written', async () => {
    const tampered = new Uint8Array(bundle);
    // Flip a byte inside the stored entity files; the zip or the checksums no longer agree.
    tampered[60] = (tampered[60] ?? 0) ^ 0xff;
    const api = fakeApi(ok, () => new Response(tampered));
    const { code } = await cli(['config', 'pull', '--out', 'tampered.zip'], api);
    expect(code).toBe(1);
    expect(leftovers('tampered.zip')).toEqual([]);
  });

  it('review 5 a stated Content-Length over BUNDLE_MAX_BYTES is refused before the body is read', async () => {
    const { body, state } = endless();
    const api = fakeApi(
      ok,
      () => new Response(body, { headers: { 'content-length': String(BUNDLE_MAX_BYTES + 1) } }),
    );
    const { code, stderr } = await cli(['config', 'pull', '--out', 'stated.zip'], api);
    expect(code).toBe(1);
    expect(stderr).toContain(
      `TOO_LARGE: the bundle download URL sent more than ${BUNDLE_MAX_BYTES} bytes`,
    );
    expect(state.read).toBeLessThanOrEqual(1);
    expect(leftovers('stated.zip')).toEqual([]);
  });

  it('review 5 without Content-Length the body is cut off just past BUNDLE_MAX_BYTES', async () => {
    const { body, state } = endless();
    const { code, stderr } = await cli(
      ['config', 'pull', '--out', 'unstated.zip'],
      fakeApi(ok, () => new Response(body)),
    );
    expect(code).toBe(1);
    expect(stderr).toContain('TOO_LARGE');
    expect(state.cancelled).toBe(true);
    expect(state.read).toBeLessThanOrEqual(BUNDLE_MAX_BYTES / (1024 * 1024) + 3);
    expect(leftovers('unstated.zip')).toEqual([]);
  });

  it('review 5 a Content-Length that lies (small) does not lift the cap', async () => {
    const { body, state } = endless();
    const api = fakeApi(ok, () => new Response(body, { headers: { 'content-length': '100' } }));
    const { code, stderr } = await cli(['config', 'pull', '--out', 'lying.zip'], api);
    expect(code).toBe(1);
    expect(stderr).toContain('TOO_LARGE');
    expect(state.cancelled).toBe(true);
    expect(leftovers('lying.zip')).toEqual([]);
  });

  it('review 5 a bundle exactly at the limit is not refused for size', async () => {
    const { body } = endless(BUNDLE_MAX_BYTES / (1024 * 1024));
    const { stderr } = await cli(
      ['config', 'pull', '--out', 'limit.zip'],
      fakeApi(ok, () => new Response(body)),
    );
    expect(stderr).not.toContain('TOO_LARGE');
    expect(stderr).toContain('CONFIG_INVALID');
  });

  it('review advisory pull refuses an existing --out without --force, and overwrites with it', async () => {
    writeFileSync(join(dir, 'existing.zip'), 'keep me');
    const refused = await cli(['config', 'pull', '--out', 'existing.zip']);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('exists; give --force to overwrite it');
    expect(refused.api.sent).toEqual([]);
    expect(readFileSync(join(dir, 'existing.zip'), 'utf8')).toBe('keep me');
    const forced = await cli(['config', 'pull', '--out', 'existing.zip', '--force']);
    expect(forced.code).toBe(0);
    expect(readBundleArchive(readFileSync(join(dir, 'existing.zip'))).ok).toBe(true);
    expect(leftovers('existing.zip')).toEqual(['existing.zip']);
  });
});

describe('WP-607 review 3: every server response is validated with Zod', () => {
  const malformed: [string, string[], Answer][] = [
    [
      'CliPartnersByCode',
      ['pull', '--partner', 'ACME', '--out', 'z1.zip'],
      () => ({ data: { partners: { edges: [{ node: { id: 1 } }] } } }),
    ],
    [
      'CliExportConfig',
      ['pull', '--out', 'z2.zip'],
      () => ({
        data: { exportConfig: { bundle: { id: 'b', version: '3', downloadUrl: 'x' }, errors: [] } },
      }),
    ],
    [
      'CliCreateUpload',
      ['diff', 'bundle.zip'],
      () => ({
        data: { createUpload: { uploadKey: 'k', url: 'https://blobs.test/u', headers: { n: 1 } } },
      }),
    ],
    [
      'CliPreviewConfigImport',
      ['diff', 'bundle.zip'],
      () => ({
        data: {
          previewConfigImport: {
            diffHash: HASH,
            changes: [{ entityType: 'partner', code: 'A', action: 'MERGE' }],
          },
        },
      }),
    ],
    [
      'CliApplyConfigImport',
      ['push', 'bundle.zip', '--yes'],
      () => ({ data: { applyConfigImport: { run: { id: 'r-1', status: 'DONE' }, errors: [] } } }),
    ],
    ['CliRunStatus', ['push', 'bundle.zip', '--yes'], () => ({ data: { run: { status: 'OK' } } })],
  ];
  it.each(malformed)(
    'review 3 a malformed %s result exits 1 and is not used',
    async (name, argv, answer) => {
      const api = fakeApi({ ...ok, [name]: answer });
      const { code, stderr, stdout } = await cli(['config', ...argv], api);
      expect(code).toBe(1);
      expect(stderr).toBe(`spur config: INTERNAL: The API's ${name} result is not as expected\n`);
      expect(stdout).not.toContain('ended');
      const operations = api.sent.map((s) => s.operationName);
      expect(operations.at(-1)).toBe(name);
    },
  );

  it('review 3 a GraphQL envelope that is not one is refused', async () => {
    const api = fakeApi({ ...ok, CliCreateUpload: () => ({ errors: 'nope' }) });
    const { code, stderr } = await cli(['config', 'diff', 'bundle.zip'], api);
    expect(code).toBe(1);
    expect(stderr).toContain('no GraphQL result');
  });

  const refusedUrls: [string, string][] = [
    ['plain http', 'http://blobs.example/x'],
    ['credentials', 'https://user:pass@blobs.test/x'],
    ['not a URL', 'blobs.test/x'],
  ];
  it.each(refusedUrls)(
    'review 3 a downloadUrl with %s is refused and never fetched',
    async (_, url) => {
      const api = fakeApi({
        ...ok,
        CliExportConfig: () => ({
          data: { exportConfig: { bundle: { id: 'b', version: 1, downloadUrl: url }, errors: [] } },
        }),
      });
      const out = `refused-${_.replace(/\W/g, '')}.zip`;
      const { code, stderr } = await cli(['config', 'pull', '--out', out], api);
      expect(code).toBe(1);
      expect(stderr).toMatch(/INTERNAL: the bundle download URL (must|is not)/);
      expect(api.transfers).toEqual([]);
      expect(existsSync(join(dir, out))).toBe(false);
    },
  );

  it.each(refusedUrls)(
    'review 3 an upload URL with %s is refused and never used',
    async (_, url) => {
      const api = fakeApi({
        ...ok,
        CliCreateUpload: () => ({ data: { createUpload: { uploadKey: 'k', url, headers: {} } } }),
      });
      const { code, stderr } = await cli(['config', 'diff', 'bundle.zip'], api);
      expect(code).toBe(1);
      expect(stderr).toMatch(/INTERNAL: the upload URL (must|is not)/);
      expect(api.transfers).toEqual([]);
      expect(api.sent.map((s) => s.operationName)).not.toContain('CliPreviewConfigImport');
    },
  );
});

describe('WP-607 review 4: the poll limit', () => {
  it('review 4 REQ-API-009 push gives up after 30 minutes of a run that stays RUNNING', async () => {
    const slept: number[] = [];
    const sleep = async (ms: number) => {
      slept.push(ms);
    };
    const api = fakeApi({
      ...ok,
      CliRunStatus: () => ({ data: { run: { id: 'r-1', status: 'RUNNING' } } }),
    });
    const { code, stderr } = await cli(
      ['config', 'push', 'bundle.zip', '--yes'],
      api,
      {},
      {
        pollMs: 60_000,
        sleep,
      },
    );
    expect(code).toBe(1);
    expect(stderr).toBe('spur config: TIMEOUT: run r-1 is still running; see the console\n');
    expect(WAIT_LIMIT_MS).toBe(30 * 60_000);
    expect(slept.reduce((a, b) => a + b, 0)).toBe(30 * 60_000);
    expect(api.sent.filter((s) => s.operationName === 'CliRunStatus')).toHaveLength(30);
  });

  it('review 4 a run that ends just before the limit is reported', async () => {
    let polls = 0;
    const api = fakeApi({
      ...ok,
      CliRunStatus: () => ({
        data: { run: { id: 'r-1', status: ++polls < 30 ? 'RUNNING' : 'OK' } },
      }),
    });
    const { code, stdout } = await cli(
      ['config', 'push', 'bundle.zip', '--yes'],
      api,
      {},
      {
        pollMs: 60_000,
        sleep: async () => {},
      },
    );
    expect(code).toBe(0);
    expect(stdout).toContain('run r-1 ended ok');
  });
});

describe('WP-607 review advisories', () => {
  it('review advisory control and escape characters in server text are stripped', async () => {
    const api = fakeApi({
      ...ok,
      CliPreviewConfigImport: () => ({
        errors: [
          {
            message: 'bad\u001b[2J\u001b]0;pwned\u0007 bundle\r',
            extensions: { code: 'BAD_USER_INPUT' },
          },
        ],
      }),
    });
    const { stderr } = await cli(['config', 'diff', 'bundle.zip'], api);
    expect(stderr).toBe('spur config: BAD_USER_INPUT: bad[2J]0;pwned bundle\n');
    for (const c of ['\u001b', '\u0007', '\r']) expect(stderr).not.toContain(c);
  });

  it('review advisory [::1] counts as localhost', () => {
    expect(graphqlEndpoint('http://[::1]:4000').href).toBe('http://[::1]:4000/graphql');
    expect(() => secureUrl('http://[::2]:4000', '--api')).toThrow(/must use https/);
  });
});
