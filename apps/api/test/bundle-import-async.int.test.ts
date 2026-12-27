import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { withTenant } from '@spur/db';
import { membership, tenant } from '@spur/db/schema';
import { type BundleContent, buildBundleArchive } from '@spur/domain';
import { compileMapping, sourceHash } from '@spur/script-runtime';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { type ConfigEnv, headersFor, probes, startConfigEnv, U } from './config-env.ts';
import { gql } from './fakes.ts';

// WP-720 (Q-750): `applyConfigImport` checks the diff hash, creates the import run and answers at
// once; the recompile and the import transaction run after the response, in the API process as
// under `local` and `memory`. Against Testcontainers Postgres, the memory blob store, snapshots
// and tracking store (config-env.ts) and the real WP-201 compiler.
const env = inject('env');
let ctx: ConfigEnv;
const as = headersFor(env);
const { rows, stage, auditCount } = probes(() => ctx);

const bench = new URL('../../../packages/test-fixtures/mappings/orders-bench/', import.meta.url);
const benchFile = (path: string) => readFileSync(new URL(path, bench));
const SOURCE = benchFile('mapping.ts').toString('utf8');
const PASS_CTX = JSON.parse(benchFile('cases/pass/ctx.json').toString('utf8'));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const BROKEN_MARKER = `BROKEN_${randomBytes(4).toString('hex')}`;
const BROKEN_SOURCE = `export default {\n  ${BROKEN_MARKER}: (\n`;

const PREVIEW = `mutation ($k: String!) {
  previewConfigImport(uploadKey: $k) { diffHash changes { entityType code action } }
}`;
const APPLY = `mutation ($k: String!, $h: String!) {
  applyConfigImport(uploadKey: $k, expectedDiffHash: $h) {
    run { id status counts { ok error } }
    errors { field code message }
  }
}`;
const RUN = `query ($id: ID!) { run(id: $id) { id status counts { ok error } } }`;

type Run = { id: string; status: string; counts: { ok: number; error: number } };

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
const archive = (content: Record<string, unknown>): Uint8Array =>
  buildBundleArchive({ ...EMPTY, ...content } as unknown as BundleContent, {
    bundleId: randomUUID(),
    sourceTenant: 'source',
    sourceEnv: 'test',
    exportedAt: new Date().toISOString(),
    scope: 'selected',
  }).bytes;

/** Version 1 of a mapping; the compiled fields are the bundle's, which import never uses. */
const version = (source: string, compiled: { compiledJs: string; sourceMap: string }) => ({
  version: 1,
  source,
  compiledJs: compiled.compiledJs,
  sourceMap: compiled.sourceMap,
  sdkVersion: '0.0.0-bundle',
  sourceHash: sourceHash(source),
  notes: null,
});
const mapping = (code: string, v: ReturnType<typeof version>, testCases = false) => ({
  code,
  name: 'Orders to JSON',
  fromEditype: 'edifact',
  fromMessageType: 'ORDERS_D96A',
  toEditype: 'json',
  toMessageType: 'acme_order_v1',
  currentVersion: 1,
  versions: [v],
  ...(testCases
    ? {
        testCases: ['pass', 'pass-again'].map((name) => ({
          name,
          ctxFixture: PASS_CTX,
          input: b64(benchFile('cases/pass/input.edi')),
          expected: b64(benchFile('cases/pass/expected.json')),
        })),
      }
    : {}),
});

let compiled: { compiledJs: string; sourceMap: string };
/** Test file keys the API stored, recorded on the shared memory blob store. */
const testFileKeys: string[] = [];

beforeAll(async () => {
  ctx = await startConfigEnv(env, 'spur_wp720', undefined, undefined, false, {
    imports: 'after-response',
  });
  const c = await compileMapping({ entry: { path: 'mapping.ts', source: SOURCE } });
  if (!c.ok) throw new Error('the bench mapping does not compile');
  compiled = { compiledJs: c.compiledJs, sourceMap: c.sourceMap };
  const put = ctx.blobs.put.bind(ctx.blobs);
  ctx.blobs.put = async (key, body, meta) => {
    if (key.includes('/tests/')) testFileKeys.push(key);
    return put(key, body, meta);
  };
}, 60_000);
afterAll(async () => {
  await ctx?.close();
});

async function emptyTenant(): Promise<{ id: string; slug: string }> {
  const id = randomUUID();
  const slug = `t-${randomBytes(4).toString('hex')}`;
  await withTenant(ctx.owner.db, id, async (tx) => {
    await tx.insert(tenant).values({ id, slug, name: slug, settings: {}, createdAt: new Date() });
    await tx.insert(membership).values({ tenantId: id, userId: U.admin, role: 'admin' });
  });
  return { id, slug };
}

async function preview(into: { slug: string }, key: string) {
  const r = await gql(ctx.yoga, PREVIEW, await as('admin', into.slug), { k: key });
  expect(r.body.errors).toBeUndefined();
  return r.body.data.previewConfigImport as { diffHash: string; changes: unknown[] };
}
async function apply(into: { slug: string }, key: string, hash: string) {
  const r = await gql(ctx.yoga, APPLY, await as('admin', into.slug), { k: key, h: hash });
  expect(r.body.errors).toBeUndefined();
  return r.body.data.applyConfigImport as { run: Run | null; errors: unknown[] };
}
/** Polls the run as `spur config push` does until it is no longer running. */
async function finished(into: { slug: string }, id: string, limitMs = 170_000): Promise<Run> {
  const until = Date.now() + limitMs;
  for (;;) {
    const r = await gql(ctx.yoga, RUN, await as('admin', into.slug), { id });
    const run = r.body.data.run as Run;
    if (run.status !== 'RUNNING') return run;
    if (Date.now() > until) throw new Error(`run ${id} still running`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const failureAudit = async (tenantId: string, runId: string) =>
  (await rows(
    tenantId,
    sql`select after from audit_event where action = 'applyConfigImport' and entity_id = ${runId}`,
  )) as { after: Record<string, unknown> }[];

describe('WP-720 asynchronous bundle import (Q-750)', () => {
  it('WP-720 AC1 REQ-API-009 backlog #317 a bundle of 1,000 mappings is accepted within 2 s and its run ends ok with the configuration of the bundle', async () => {
    const into = await emptyTenant();
    const v = version(SOURCE, compiled);
    const codes = Array.from({ length: 1000 }, (_, i) => `M-${String(i).padStart(4, '0')}`);
    const key = await stage(
      into.id,
      'config_bundle',
      archive({ mappings: codes.map((code) => mapping(code, v)) }),
    );
    const diff = await preview(into, key);
    expect(diff.changes).toHaveLength(1000);
    const started = performance.now();
    const accepted = await apply(into, key, diff.diffHash);
    const elapsed = performance.now() - started;
    expect(accepted.errors).toEqual([]);
    expect(elapsed).toBeLessThan(2000);
    expect(accepted.run?.status).toBe('RUNNING');
    const run = await finished(into, accepted.run?.id ?? '');
    expect(run).toMatchObject({ status: 'OK', counts: { ok: 1000, error: 0 } });
    const stored = await rows(
      into.id,
      sql`select m.code, v.sdk_version, v.compiled_js is not null as compiled
            from mapping m join mapping_version v on v.mapping_id = m.id order by m.code`,
    );
    expect(stored.map((r) => r.code)).toEqual(codes);
    expect(stored.every((r) => r.compiled === true && r.sdk_version !== '0.0.0-bundle')).toBe(true);
    // The configuration now matches the bundle: a second preview is empty.
    expect((await preview(into, key)).changes).toEqual([]);
  }, 240_000);

  it('WP-720 AC2 Q-656 deliverable 4 a mapping that does not compile previews, then ends its run error naming it; nothing is applied and no test file stays', async () => {
    const into = await emptyTenant();
    const good = `GOOD-${randomBytes(3).toString('hex')}`;
    const broken = `BROKEN-${randomBytes(3).toString('hex')}`;
    const key = await stage(
      into.id,
      'config_bundle',
      archive({
        mappings: [
          mapping(good, version(SOURCE, compiled), true),
          mapping(broken, version(BROKEN_SOURCE, compiled)),
        ],
      }),
    );
    const before = testFileKeys.length;
    // Deliverable 4: the preview no longer compiles, so it lists the broken mapping.
    const diff = await preview(into, key);
    expect(diff.changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: broken, action: 'CREATE' })]),
    );
    const accepted = await apply(into, key, diff.diffHash);
    expect(accepted.errors).toEqual([]);
    const run = await finished(into, accepted.run?.id ?? '');
    expect(run.status).toBe('ERROR');
    const audits = await failureAudit(into.id, run.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.after).toMatchObject({
      status: 'error',
      reason: expect.stringMatching(
        new RegExp(`^mappings ${broken} version 1 does not compile at line \\d+ column \\d+$`),
      ),
    });
    // REQ-CON-008: neither the audit nor the logs hold the source.
    expect(JSON.stringify(audits)).not.toContain(BROKEN_MARKER);
    expect(JSON.stringify(ctx.logger.lines)).not.toContain(BROKEN_MARKER);
    expect(await rows(into.id, sql`select id from mapping`)).toEqual([]);
    // The bundle fault is found before any test file is stored (WP-719 clean-up not needed).
    expect(testFileKeys.slice(before).filter((k) => k.includes(into.id))).toEqual([]);
  }, 60_000);

  it('WP-720 AC3 applying the same upload twice with the same hash creates one import and returns the first run', async () => {
    const into = await emptyTenant();
    const code = `TWICE-${randomBytes(3).toString('hex')}`;
    const key = await stage(
      into.id,
      'config_bundle',
      archive({ mappings: [mapping(code, version(SOURCE, compiled))] }),
    );
    const diff = await preview(into, key);
    const [one, two] = await Promise.all([
      apply(into, key, diff.diffHash),
      apply(into, key, diff.diffHash),
    ]);
    expect(one.run?.id).toBeDefined();
    expect(two.run?.id).toBe(one.run?.id);
    const run = await finished(into, one.run?.id ?? '');
    expect(run.status).toBe('OK');
    // After the run ended, the same call still answers the first run and imports nothing.
    const three = await apply(into, key, diff.diffHash);
    expect(three).toEqual({
      run: expect.objectContaining({ id: run.id, status: 'OK' }),
      errors: [],
    });
    expect(await auditCount(into.id, 'applyConfigImport', run.id)).toBe(1);
    expect(await rows(into.id, sql`select id from mapping where code = ${code}`)).toHaveLength(1);
  }, 60_000);

  it('WP-720 AC3 two applies of the same upload and hash in the same millisecond start one import', async () => {
    // CI run 52123665562: both applies passed the run check before either created the run and
    // read the same clock millisecond, so both took the run as theirs and started the import;
    // the second import found the diff applied and audited the run as a stale error. Here the
    // clock stands still and both applies read the staged bundle before either goes on.
    const into = await emptyTenant();
    const code = `SAME-MS-${randomBytes(3).toString('hex')}`;
    const key = await stage(
      into.id,
      'config_bundle',
      archive({ mappings: [mapping(code, version(SOURCE, compiled))] }),
    );
    const diff = await preview(into, key);
    const get = ctx.blobs.get.bind(ctx.blobs);
    const now = ctx.clock.now;
    let reads = 0;
    let bothRead: () => void = () => {};
    const together = new Promise<void>((resolve) => {
      bothRead = resolve;
    });
    ctx.blobs.get = async (k, range) => {
      if (k === key && ++reads <= 2) {
        if (reads === 2) bothRead();
        await together;
      }
      return get(k, range);
    };
    let one: Awaited<ReturnType<typeof apply>>;
    let two: Awaited<ReturnType<typeof apply>>;
    try {
      const still = now();
      ctx.clock.now = () => new Date(still);
      [one, two] = await Promise.all([
        apply(into, key, diff.diffHash),
        apply(into, key, diff.diffHash),
      ]);
      ctx.clock.now = now;
      expect(one.run?.id).toBeDefined();
      expect(two.run?.id).toBe(one.run?.id);
      const run = await finished(into, one.run?.id ?? '');
      expect(run.status).toBe('OK');
      // Each apply reads the bundle once, and each import once: a second import reads it again.
      expect(reads).toBe(3);
    } finally {
      ctx.clock.now = now;
      ctx.blobs.get = get;
    }
    const runId = one.run?.id ?? '';
    expect(await auditCount(into.id, 'applyConfigImport', runId)).toBe(1);
    expect((await failureAudit(into.id, runId)).map((a) => a.after.status)).not.toContain('error');
    expect(await rows(into.id, sql`select id from mapping where code = ${code}`)).toHaveLength(1);
  }, 60_000);

  it('WP-720 Q-750 a hash that differs from the bundle is refused at once and creates no run', async () => {
    const into = await emptyTenant();
    const key = await stage(
      into.id,
      'config_bundle',
      archive({
        mappings: [mapping(`STALE-${randomBytes(3).toString('hex')}`, version(SOURCE, compiled))],
      }),
    );
    const result = await apply(into, key, 'f'.repeat(64));
    expect(result.run).toBeNull();
    expect(result.errors).toEqual([expect.objectContaining({ code: 'CONFLICT' })]);
  }, 60_000);
});
