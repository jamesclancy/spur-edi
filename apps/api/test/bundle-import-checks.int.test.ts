import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  bootstrapBucket,
  createLocalS3Client,
  parseLocalStackEnv,
  S3BlobStore,
} from '@spur/adapters-aws';
import { createMemoryTrackingStore, MemoryBlobStore } from '@spur/adapters-local';
import { createBundlesRepository, withTenant } from '@spur/db';
import { channel } from '@spur/db/schema';
import { type BundleContent, buildBundleArchive, isSpurError, SpurError } from '@spur/domain';
import type { AuditRow } from '@spur/graphql';
import type { BlobStore } from '@spur/ports';
import { compileMapping } from '@spur/script-runtime';
import { sql } from 'drizzle-orm';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { parse } from 'yaml';
import { inlineImportRunner } from '../src/sources/bundle-import-runner.ts';
import {
  type BundlesDeps,
  configImporter,
  databaseBundlesSource,
  executeImport,
  STALE_IMPORT_REASON,
} from '../src/sources/bundles.ts';
import { type ConfigEnv, codes, headersFor, probes, startConfigEnv, T, U } from './config-env.ts';
import { captureLogger, gql } from './fakes.ts';

// WP-719: bundle import checks every channel's settings with its registered schema (Q-587),
// deletes the test files an import stored when its transaction rolls back (backlog #314 review),
// and never shows or audits mapping source (Q-749). Against Testcontainers Postgres
// (config-env.ts), the memory blob store, and the local S3 server of docker/compose.yaml (pinned
// image, random host port) through S3BlobStore.
const env = inject('env');
let ctx: ConfigEnv;
const as = headersFor(env);
const { rows, stage } = probes(() => ctx);
const clock = { now: () => new Date() };

const bench = new URL('../../../packages/test-fixtures/mappings/orders-bench/', import.meta.url);
const benchFile = (path: string) => readFileSync(new URL(path, bench));
const SOURCE = benchFile('mapping.ts').toString('utf8');
const PASS_CTX = JSON.parse(benchFile('cases/pass/ctx.json').toString('utf8'));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

const PREVIEW = `mutation ($k: String!) {
  previewConfigImport(uploadKey: $k) { diffHash changes { entityType code action before after } }
}`;
const APPLY = `mutation ($k: String!, $h: String!) {
  applyConfigImport(uploadKey: $k, expectedDiffHash: $h) {
    run { id status }
    errors { field code message }
  }
}`;

// Placeholders for a throwaway container, not secrets.
const ROOT = { accessKeyId: 'b719accesskey', secretAccessKey: 'b719-secret-key-1234' };
let server: StartedTestContainer;
let s3: ReturnType<typeof createLocalS3Client>;
let bucket: string;

beforeAll(async () => {
  ctx = await startConfigEnv(env, 'spur_wp719');
  const compose = parse(
    readFileSync(fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url)), 'utf8'),
  ) as { services: { s3: { image: string; command: string[] } } };
  server = await new GenericContainer(compose.services.s3.image)
    .withEnvironment({
      ROOT_ACCESS_KEY_ID: ROOT.accessKeyId,
      ROOT_SECRET_ACCESS_KEY: ROOT.secretAccessKey,
      VGW_REGION: 'us-east-1',
      VGW_PORT: ':7070',
      VGW_HEALTH: '/health',
      VGW_QUIET: 'true',
    })
    .withCommand(compose.services.s3.command)
    .withTmpFs({ '/data': 'rw' })
    .withExposedPorts(7070)
    .withWaitStrategy(Wait.forHttp('/health', 7070).forStatusCode(200))
    .start();
  s3 = createLocalS3Client(
    parseLocalStackEnv({
      SPUR_S3_ENDPOINT: `http://${server.getHost()}:${server.getMappedPort(7070)}`,
      SPUR_AWS_ACCESS_KEY_ID: ROOT.accessKeyId,
      SPUR_AWS_SECRET_ACCESS_KEY: ROOT.secretAccessKey,
    }),
  );
  bucket = `b719-${randomUUID()}`;
  await bootstrapBucket(s3, bucket);
});
afterAll(async () => {
  s3?.destroy();
  await server?.stop();
  await ctx?.close();
});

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
const uniqueCode = (prefix: string) => `${prefix}-${randomBytes(3).toString('hex')}`;

function archive(content: Record<string, unknown>): Uint8Array {
  return buildBundleArchive({ ...EMPTY, ...content } as unknown as BundleContent, {
    bundleId: randomUUID(),
    sourceTenant: 'source',
    sourceEnv: 'test',
    exportedAt: new Date().toISOString(),
    scope: 'selected',
  }).bytes;
}

async function benchVersion(version: number) {
  const compiled = await compileMapping({ entry: { path: 'mapping.ts', source: SOURCE } });
  if (!compiled.ok) throw new Error('the bench mapping does not compile');
  return {
    version,
    source: SOURCE,
    compiledJs: compiled.compiledJs,
    sourceMap: compiled.sourceMap,
    sdkVersion: compiled.sdkVersion,
    sourceHash: compiled.sourceHash,
    notes: null,
  };
}

/** The bench mapping with published version 1 and two test cases, under a new code. */
async function benchMapping(code: string, testCases = true) {
  const file = (path: string) => b64(benchFile(path));
  return {
    code,
    name: 'Orders to JSON',
    fromEditype: 'edifact',
    fromMessageType: 'ORDERS_D96A',
    toEditype: 'json',
    toMessageType: 'acme_order_v1',
    currentVersion: 1,
    versions: [await benchVersion(1)],
    ...(testCases
      ? {
          testCases: ['pass', 'pass-again'].map((name) => ({
            name,
            ctxFixture: PASS_CTX,
            input: file('cases/pass/input.edi'),
            expected: file('cases/pass/expected.json'),
          })),
        }
      : {}),
  };
}

const sftpOut = (code: string, settings: Record<string, unknown>) => ({
  code,
  name: 'SFTP out',
  direction: 'out',
  type: 'sftp',
  settings,
  scheduleCron: null,
  timezone: 'UTC',
  filenameTemplate: null,
  archive: false,
  active: true,
});
const SFTP_SETTINGS = {
  host: 'sftp.example',
  port: 22,
  username: 'spur',
  hostKeys: [`SHA256:${'A'.repeat(43)}`],
  outboundPath: '/out',
};

const digestOf = (source: string) => ({
  sourceSha256: createHash('sha256').update(source, 'utf8').digest('hex'),
  sourceBytes: Buffer.byteLength(source, 'utf8'),
});

describe('WP-719 AC1 Q-587 bundle channels are checked with the registered settings schemas', () => {
  it('WP-719 AC1 a channel missing a required field of its type is refused at preview and apply, naming the channel and field', async () => {
    const code = uniqueCode('SFTP');
    const { username: _, ...settings } = SFTP_SETTINGS;
    const key = await stage(
      T.acme,
      'config_bundle',
      archive({ channels: [sftpOut(code, settings)] }),
    );
    const preview = await gql(ctx.yoga, PREVIEW, await as('admin'), { k: key });
    expect(codes(preview.body)).toEqual(['BAD_USER_INPUT']);
    expect(preview.body.errors[0].message).toMatch(
      new RegExp(`^channels ${code} settings\\.username: `),
    );
    const apply = await gql(ctx.yoga, APPLY, await as('admin'), { k: key, h: 'h' });
    expect(apply.body.data.applyConfigImport).toEqual({
      run: null,
      errors: [
        {
          field: ['uploadKey'],
          code: 'CONFIG_INVALID',
          message: expect.stringMatching(new RegExp(`^channels ${code} settings\\.username: `)),
        },
      ],
    });
    const stored = await rows(T.acme, sql`select id from channel where code = ${code}`);
    expect(stored).toEqual([]);
  });

  it('WP-719 AC1 a channel whose settings pass its schema imports as before', async () => {
    const code = uniqueCode('SFTP');
    const key = await stage(
      T.acme,
      'config_bundle',
      archive({ channels: [sftpOut(code, SFTP_SETTINGS)] }),
    );
    const preview = await gql(ctx.yoga, PREVIEW, await as('admin'), { k: key });
    expect(preview.body.errors).toBeUndefined();
    const { diffHash } = preview.body.data.previewConfigImport;
    const apply = await gql(ctx.yoga, APPLY, await as('admin'), { k: key, h: diffHash });
    expect(apply.body.data.applyConfigImport).toMatchObject({ errors: [], run: { status: 'OK' } });
  });
});

describe('WP-719 AC4 REQ-API-008 import previews and audits carry the source digest', () => {
  it('WP-719 AC4 no import preview or audit_event holds mapping source; each shows the digest and length', async () => {
    const code = uniqueCode('BENCH');
    const key = await stage(
      T.acme,
      'config_bundle',
      archive({ mappings: [await benchMapping(code, false)] }),
    );
    const preview = await gql(ctx.yoga, PREVIEW, await as('admin'), { k: key });
    expect(preview.body.errors).toBeUndefined();
    const { diffHash, changes } = preview.body.data.previewConfigImport;
    expect(changes).toEqual([
      expect.objectContaining({
        entityType: 'mapping',
        code,
        after: expect.objectContaining({
          versions: [expect.objectContaining({ version: 1, compiled: true, ...digestOf(SOURCE) })],
        }),
      }),
    ]);
    expect(JSON.stringify(changes)).not.toContain('checkOrderNumber');
    const apply = await gql(ctx.yoga, APPLY, await as('admin'), { k: key, h: diffHash });
    expect(apply.body.data.applyConfigImport.errors).toEqual([]);
    const [mapping] = await rows(T.acme, sql`select id from mapping where code = ${code}`);
    const audits = await rows(
      T.acme,
      sql`select before, after from audit_event where action = 'applyConfigImport' and entity_id = ${mapping?.id}`,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.after).toMatchObject({ versions: [{ version: 1, ...digestOf(SOURCE) }] });
    expect(JSON.stringify(audits)).not.toContain('checkOrderNumber');
  });
});

/**
 * WP-720: the bundles source over `deps` with the import awaited, and the audit rows it wrote;
 * the run's error reason is the last of them (SPEC-Q-898).
 */
function waitingSource(deps: BundlesDeps) {
  const audits: AuditRow[] = [];
  const full: BundlesDeps = {
    ...deps,
    audit: {
      write: async (row) => {
        audits.push(row);
      },
    },
  };
  const runner = inlineImportRunner((job) => executeImport(full, job), { wait: true });
  return { source: databaseBundlesSource({ ...full, runner }, T.acme), audits };
}
const reasonOf = (audits: AuditRow[]) => audits.at(-1)?.after?.reason;

/** `blobs`, with every test file key it stores recorded. */
function recording(blobs: BlobStore) {
  const testKeys: string[] = [];
  const store = Object.create(blobs) as BlobStore;
  store.put = async (key, body, meta) => {
    const ref = await blobs.put(key, body, meta);
    if (key.includes('/tests/')) testKeys.push(key);
    return ref;
  };
  store.delete = (key) => blobs.delete(key);
  store.get = (key) => blobs.get(key);
  store.presignGet = (key, ttl) => blobs.presignGet(key, ttl);
  return { store, testKeys };
}

async function exists(blobs: BlobStore, key: string): Promise<boolean> {
  try {
    for await (const _ of await blobs.get(key)) break;
    return true;
  } catch (error) {
    if (isSpurError(error) && error.code === 'NOT_FOUND') return false;
    throw error;
  }
}

describe.each([
  ['memory', () => new MemoryBlobStore({ clock }) as BlobStore],
  ['local S3', () => new S3BlobStore({ client: s3, bucket }) as BlobStore],
])(
  'WP-719 AC2 backlog #314 review an import that rolls back deletes its test files (%s)',
  (_, blobsOf) => {
    it('WP-719 AC2 the stored test files are gone and the run error says the import was rolled back', async () => {
      const { store, testKeys } = recording(blobsOf());
      const logger = captureLogger();
      let failCompile = false;
      const real = configImporter({ db: ctx.app.db, snapshots: ctx.snapshots, clock });
      const { source, audits } = waitingSource({
        db: ctx.app.db,
        bundles: createBundlesRepository(),
        blobs: store,
        clock,
        snapshots: ctx.snapshots,
        tracking: createMemoryTrackingStore({ clock }),
        sourceEnv: 'test',
        logger,
        importer: {
          ...real,
          // Fails inside the transaction, after the test files were stored.
          compile: async (tx, tenantId) => {
            if (failCompile)
              throw new SpurError('CONFIG_INVALID', 'The configuration does not compile');
            return real.compile(tx, tenantId);
          },
        },
      });
      const code = uniqueCode('BENCH');
      const id = randomUUID();
      const key = `t/${T.acme}/uploads/config_bundle/${id}`;
      await store.put(key, archive({ mappings: [await benchMapping(code)] }), {
        tenantId: T.acme,
        artifactId: id,
        contentType: 'application/zip',
      });
      const preview = await source.previewImport(key);
      if ('invalid' in preview) throw new Error(preview.invalid);
      expect(testKeys).toEqual([]);
      failCompile = true;
      const result = await source.applyImport(key, preview.diffHash, U.admin, async () => {});
      expect(result).toMatchObject({ run: { status: 'error' } });
      expect(reasonOf(audits)).toBe(
        'The configuration does not compile; the import was rolled back and the 4 test files it stored were deleted',
      );
      expect(testKeys).toHaveLength(4);
      for (const testKey of testKeys) expect(await exists(store, testKey)).toBe(false);
      expect(await rows(T.acme, sql`select id from mapping where code = ${code}`)).toEqual([]);
      expect(logger.lines.map((l) => l.message)).toEqual(['bundle_import.refused']);
    });
  },
);

describe('WP-719 AC2 backlog #314 review an apply that goes stale inside the import lock', () => {
  it('WP-719 AC2 a concurrent change between the first plan and the lock deletes the stored test files and says so', async () => {
    const { store, testKeys } = recording(new MemoryBlobStore({ clock }) as BlobStore);
    const logger = captureLogger();
    const repo = createBundlesRepository();
    const channelCode = uniqueCode('SFTP');
    const mappingCode = uniqueCode('BENCH');
    let concurrent = false;
    const { source, audits } = waitingSource({
      db: ctx.app.db,
      bundles: {
        ...repo,
        // Another import commits the bundle's channel, under another name, after this apply
        // stored its test files and before it takes the lock and plans again.
        lockImport: async (tx, tenantId) => {
          if (concurrent) {
            await withTenant(ctx.owner.db, T.acme, (other) =>
              other.insert(channel).values({
                id: randomUUID(),
                tenantId: T.acme,
                ...sftpOut(channelCode, SFTP_SETTINGS),
                name: 'Changed concurrently',
              }),
            );
          }
          return repo.lockImport(tx, tenantId);
        },
      },
      blobs: store,
      clock,
      snapshots: ctx.snapshots,
      tracking: createMemoryTrackingStore({ clock }),
      sourceEnv: 'test',
      logger,
    });
    const id = randomUUID();
    const key = `t/${T.acme}/uploads/config_bundle/${id}`;
    const bundle = archive({
      channels: [sftpOut(channelCode, SFTP_SETTINGS)],
      mappings: [await benchMapping(mappingCode)],
    });
    await store.put(key, bundle, { tenantId: T.acme, artifactId: id, contentType: 'x' });
    const preview = await source.previewImport(key);
    if ('invalid' in preview) throw new Error(preview.invalid);
    concurrent = true;
    const result = await source.applyImport(key, preview.diffHash, U.admin, async () => {});
    // WP-720: the import finds the change under its lock; the run ends error and says so.
    expect(result).toMatchObject({ run: { status: 'error' } });
    expect(reasonOf(audits)).toBe(
      `${STALE_IMPORT_REASON}; the import was rolled back and the 4 test files it stored were deleted`,
    );
    expect(testKeys).toHaveLength(4);
    for (const testKey of testKeys) expect(await exists(store, testKey)).toBe(false);
    expect(await rows(T.acme, sql`select id from mapping where code = ${mappingCode}`)).toEqual([]);
    expect(logger.lines.map((l) => l.message)).toEqual(['bundle_import.refused']);
  });
});
