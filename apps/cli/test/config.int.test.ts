import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { silentLogger } from '@spur/adapters-local';
import { type Api, buildApi } from '@spur/api/src/wiring.ts';
import {
  createDbClient,
  type DbClient,
  generateApiKeyFor,
  hashApiKey,
  migrateUp,
  SEED_IDS,
  seed,
  withTenant,
} from '@spur/db';
import { apiKey, channel, membership, tenant } from '@spur/db/schema';
import { type BundleContent, buildBundleArchive, readBundleArchive } from '@spur/domain';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { runCli } from '../src/main.ts';

// WP-607 AC1 to AC3 (and AC9 offline): the CLI against two API instances built from the
// environment as `pnpm dev:api` builds it (memory adapters, SPUR_ENV=production, so only the
// CLI's persisted documents run), over one Testcontainers Postgres with two tenants. Each
// instance has its own blob store behind its own presigned URLs, as two environments would.

const env = inject('env');
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
const TARGET = randomUUID();
const keys = {
  source: { id: randomUUID(), tenantId: T.acme, scopes: ['admin'] },
  target: { id: randomUUID(), tenantId: TARGET, scopes: ['admin'] },
  developer: { id: randomUUID(), tenantId: TARGET, scopes: ['developer'] },
};
const raw = Object.fromEntries(
  Object.entries(keys).map(([name, k]) => [name, generateApiKeyFor(k.id)]),
) as Record<keyof typeof keys, string>;
const SECRET_REF = `arn:aws:secretsmanager:eu-west-1:000000000000:secret:spur/${randomUUID()}`;
const MANIFEST = fileURLToPath(new URL('../persisted-documents.json', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'b607-int-'));

let owner: DbClient;
const instances: { api: Api; server: Server; url: string }[] = [];

/** One API instance with an HTTP server for `/graphql` and its presigned `/blobs` URLs. */
async function startInstance(databaseUrl: string) {
  let api: Api | undefined;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!url.pathname.startsWith('/blobs/') || api === undefined) {
      api?.yoga(req, res);
      return;
    }
    const blobs = api.adapters.blobs;
    const key = url.pathname.slice('/blobs/'.length).split('/').map(decodeURIComponent).join('/');
    const op = url.searchParams.get('op');
    void (async () => {
      if (req.method === 'PUT' && op === 'put') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        await blobs.put(key, new Uint8Array(Buffer.concat(chunks)), {
          tenantId: key.split('/')[1] ?? '',
          artifactId: randomUUID(),
          contentType: req.headers['content-type'] ?? 'application/octet-stream',
        });
        res.end();
        return;
      }
      if (req.method === 'GET' && op === 'get') {
        for await (const chunk of await blobs.get(key)) res.write(chunk);
        res.end();
        return;
      }
      res.statusCode = 405;
      res.end();
    })().catch(() => {
      res.statusCode = 500;
      res.end();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api = buildApi(
    {
      SPUR_ENV: 'production',
      SPUR_RUNTIME: 'memory',
      SPUR_DATABASE_URL: databaseUrl,
      SPUR_PERSISTED_DOCUMENTS: MANIFEST,
      SPUR_PRESIGN_BASE_URL: `${url}/blobs`,
    },
    silentLogger,
  );
  instances.push({ api, server, url });
  return url;
}

beforeAll(async () => {
  const database = `spur_cli_${randomBytes(6).toString('hex')}`;
  const base = { host: env.pg.host, port: env.pg.port };
  const admin = new pg.Client({
    ...base,
    database: 'postgres',
    user: 'postgres',
    password: env.pg.superuserPassword,
  });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database} OWNER spur_owner`);
  await admin.end();
  owner = createDbClient({ ...base, database, user: 'spur_owner', password: env.pg.ownerPassword });
  const migrator = await owner.pool.connect();
  await migrateUp(migrator);
  migrator.release();
  await seed(owner.db);
  await withTenant(owner.db, TARGET, async (tx) => {
    await tx
      .insert(tenant)
      .values({ id: TARGET, slug: 'target', name: 'Target', settings: {}, createdAt: new Date() });
    await tx.insert(membership).values({ tenantId: TARGET, userId: U.admin, role: 'admin' });
  });
  await withTenant(owner.db, T.acme, (tx) =>
    tx.insert(channel).values({
      id: randomUUID(),
      tenantId: T.acme,
      code: 'AS2-IN',
      name: 'AS2 in',
      direction: 'in',
      type: 'as2',
      // Settings the registered as2 schema accepts: bundle import checks them (Q-587, WP-719).
      settings: {
        agreementId: 'a-0123456789abcdef0',
        serverId: 's-0123456789abcdef0',
        localProfileId: 'p-0123456789abcdef0',
        partnerProfileId: 'p-0123456789abcdef1',
      },
      secretRef: SECRET_REF,
      timezone: 'UTC',
      archive: false,
      active: true,
    }),
  );
  for (const [name, k] of Object.entries(keys)) {
    await withTenant(owner.db, k.tenantId, (tx) =>
      tx.insert(apiKey).values({
        id: k.id,
        tenantId: k.tenantId,
        name: `cli ${name}`,
        keyHash: hashApiKey(raw[name as keyof typeof keys]),
        scopes: k.scopes,
        createdBy: U.admin,
      }),
    );
  }
  const appUrl = `postgres://spur_app:${encodeURIComponent(env.pg.appPassword)}@${base.host}:${base.port}/${database}`;
  await startInstance(appUrl);
  await startInstance(appUrl);
});

afterAll(async () => {
  for (const { api, server } of instances) {
    await new Promise((done) => server.close(done));
    await api.close();
  }
  await owner?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function spur(argv: string[], key: string, api: string) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(['config', ...argv], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    cwd: dir,
    env: { SPUR_API_KEY: key, SPUR_API_URL: api },
    pollMs: 10,
  });
  const output = stdout + stderr;
  // AC6 on the real API: no key, no signature query and no secret reference is ever printed.
  for (const secret of [...Object.values(raw), SECRET_REF, '?op=']) {
    expect(output).not.toContain(secret);
  }
  return { code, stdout, stderr };
}

interface Diff {
  diffHash: string;
  changes: { entityType: string; code: string; action: string }[];
}

describe('WP-607 config promotion between two tenants on two local API instances', () => {
  const source = () => instances[0]?.url ?? '';
  const target = () => instances[1]?.url ?? '';
  let bundleCodes: string[];
  let firstDiff: Diff;

  it('AC1 section 16 pull from tenant A writes a valid bundle', async () => {
    const pulled = await spur(['pull', '--all', '--out', 'a.zip'], raw.source, source());
    expect(pulled.stderr).toBe('');
    expect(pulled.code).toBe(0);
    expect(pulled.stdout).toMatch(/^bundle \S+ version 1 written to .*a\.zip \(.*partners 3/);
    const read = readBundleArchive(readFileSync(join(dir, 'a.zip')));
    if (!read.ok) throw new Error(read.message);
    expect(read.manifest.sourceTenant).toBe('acme');
    bundleCodes = Object.entries(read.content)
      .flatMap(([type, list]) => list.map((e) => `${type}:${e.code}`))
      .sort();
    expect(bundleCodes).toContain('channels:AS2-IN');
  });

  it('AC1 diff against empty tenant B lists every entity as an addition', async () => {
    const diff = await spur(['diff', 'a.zip', '--json'], raw.target, target());
    expect(diff.code).toBe(0);
    firstDiff = JSON.parse(diff.stdout) as Diff;
    // The diff names an entity type in the singular (`partner`), the bundle file in the plural.
    expect(firstDiff.changes.every((c) => c.action === 'CREATE')).toBe(true);
    expect(firstDiff.changes.map((c) => `${c.entityType}s:${c.code}`).sort()).toEqual(bundleCodes);
    const text = await spur(['diff', 'a.zip'], raw.target, target());
    expect(text.stdout).toContain(`diff hash: ${firstDiff.diffHash}`);
    expect(text.stdout).toContain('  + AS2-IN (create)');
  });

  it('AC2 Q-338 push with a hash that differs from the preview exits 1 and applies nothing', async () => {
    const pushed = await spur(
      ['push', 'a.zip', '--expect-hash', 'f'.repeat(64)],
      raw.target,
      target(),
    );
    expect(pushed.code).toBe(1);
    expect(pushed.stderr).toContain('nothing applied');
    const again = JSON.parse(
      (await spur(['diff', 'a.zip', '--json'], raw.target, target())).stdout,
    );
    expect(again.diffHash).toBe(firstDiff.diffHash);
  });

  it('AC3 section 15 REQ-SEC-005 a key below admin is refused by the API and the CLI exits 1', async () => {
    const pushed = await spur(['push', 'a.zip', '--yes'], raw.developer, target());
    expect(pushed.code).toBe(1);
    expect(pushed.stderr).toMatch(/^spur config: FORBIDDEN: /);
    const again = JSON.parse(
      (await spur(['diff', 'a.zip', '--json'], raw.target, target())).stdout,
    );
    expect(again.diffHash).toBe(firstDiff.diffHash);
  });

  it('AC1 AC9 WP-720 AC4 REQ-API-009 push with the hash applies, waits for the run to end ok, and a second diff is empty', async () => {
    const pushed = await spur(
      ['push', 'a.zip', '--expect-hash', firstDiff.diffHash],
      raw.target,
      target(),
    );
    expect(pushed.stderr).toBe('');
    expect(pushed.code).toBe(0);
    expect(pushed.stdout).toMatch(/run \S+ accepted\nrun \S+ ended ok\n$/);
    const after = await spur(['diff', 'a.zip', '--json'], raw.target, target());
    expect((JSON.parse(after.stdout) as Diff).changes).toEqual([]);
    const text = await spur(['diff', 'a.zip'], raw.target, target());
    expect(text.stdout).toContain('No changes');
  });
});

describe('WP-720 AC4 push waits for the asynchronous import run (Q-750)', () => {
  it('WP-720 AC4 REQ-API-009 a bundle whose mapping does not compile previews, its run ends error and push exits 1', async () => {
    const source = 'export default {\n  broken: (\n';
    const content = {
      partners: [],
      partnerGroups: [],
      envelopeProfiles: [],
      channels: [],
      routes: [],
      rules: [],
      grammars: [],
      codeLists: [],
      mappings: [
        {
          code: `BROKEN-${randomBytes(3).toString('hex')}`,
          name: 'Does not compile',
          fromEditype: 'json',
          fromMessageType: 'acme_order_v1',
          toEditype: 'json',
          toMessageType: 'acme_order_v1',
          currentVersion: 1,
          versions: [
            {
              version: 1,
              source,
              compiledJs: null,
              sourceMap: null,
              sdkVersion: '0.0.0',
              sourceHash: createHash('sha256').update(source, 'utf8').digest('hex'),
              notes: null,
            },
          ],
        },
      ],
    } as unknown as BundleContent;
    const { bytes } = buildBundleArchive(content, {
      bundleId: randomUUID(),
      sourceTenant: 'source',
      sourceEnv: 'test',
      exportedAt: new Date().toISOString(),
      scope: 'selected',
    });
    writeFileSync(join(dir, 'broken.zip'), bytes);
    const pushed = await spur(['push', 'broken.zip', '--yes'], raw.target, instances[1]?.url ?? '');
    expect(pushed.code).toBe(1);
    // Deliverable 4: the preview no longer compiles, so the apply is accepted and its run fails.
    expect(pushed.stdout).toMatch(/run \S+ accepted\nrun \S+ ended error\n$/);
  });
});
