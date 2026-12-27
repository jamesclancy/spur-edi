import { randomBytes, randomUUID } from 'node:crypto';
import { parseBundleEntities, splitMappingExtras, withTenant } from '@spur/db';
import { membership, tenant } from '@spur/db/schema';
import { type BundleContent, buildBundleArchive, readBundleArchive } from '@spur/domain';
import { configDiff, diffHashOf } from '@spur/graphql';
import type { ScriptBundle } from '@spur/ports';
import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost } from '@spur/ports/contract';
import { compileMapping, createQuickJsRuntime, sourceHash } from '@spur/script-runtime';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { MAPPING_ENTRY_PATH, TEST_FILE_MAX_BYTES } from '../src/sources/mappings.ts';
import { type ConfigEnv, codes, headersFor, probes, startConfigEnv, T, U } from './config-env.ts';
import { gql } from './fakes.ts';

// WP-538: bundle import compiles every mapping version and draft from its source and stores that
// compile, never the bundle's script (Q-655), refuses a source that does not compile (Q-656) and
// computes the preview and its hash after the replacement. Against Testcontainers Postgres, the
// memory blob store and snapshots, the real WP-201 compiler and the QuickJS runtime
// (config-env.ts). The source tenant is acme; each import goes into a fresh empty tenant.
const env = inject('env');
let ctx: ConfigEnv;
const as = headersFor(env);
const { rows, stage } = probes(() => ctx);

const MARK = randomBytes(4).toString('hex');
/** A literal of the source, which its compile and source map carry too (AC8). */
const SOURCE_MARKER = `FROM_SOURCE_${MARK}`;
const TAMPER_MARKER = `TAMPERED_${MARK}`;
const mappingSource = (marker: string) => `import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'json', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(_inn, ctx) {
    const out = ctx.newDoc();
    out.set('header', { orderNumber: '${marker}' });
    return out;
  },
});
`;
const SOURCE = mappingSource(SOURCE_MARKER);
const DRAFT_SOURCE = `${SOURCE}// the draft\n`;

const PREVIEW = `mutation ($k: String!) {
  previewConfigImport(uploadKey: $k) { diffHash changes { entityType code action before after } }
}`;
const APPLY = `mutation ($k: String!, $h: String!) {
  applyConfigImport(uploadKey: $k, expectedDiffHash: $h) {
    run { id status counts { ok error } }
    errors { field code message }
  }
}`;
const SAVE = `mutation ($input: MappingDraftInput!) {
  saveMappingDraft(input: $input) { mapping { id } errors { field code message } }
}`;
const PUBLISH = `mutation ($mappingId: ID!, $overrideReason: String) {
  publishMapping(mappingId: $mappingId, overrideReason: $overrideReason) { mapping { id } errors { field code message } }
}`;
const RULE = `mutation ($input: TranslationRuleInput!) {
  upsertTranslationRule(input: $input) { translationRule { id } errors { field code message } }
}`;
const EXPORT = `mutation ($scope: ConfigScopeInput!) {
  exportConfig(scope: $scope) { bundle { id } errors { field code message } }
}`;

type Change = { entityType: string; code: string; action: string; before: unknown; after: unknown };
type Version = {
  version: number;
  source: string;
  compiledJs: string | null;
  sourceMap: string | null;
  sdkVersion: string;
  sourceHash: string;
  notes: string | null;
};
type BundleMapping = { code: string; versions: Version[]; draft?: Version } & Record<
  string,
  unknown
>;

async function compiled(source: string) {
  const c = await compileMapping({ entry: { path: MAPPING_ENTRY_PATH, source } });
  if (!c.ok) throw new Error('the test source does not compile');
  return {
    compiledJs: c.compiledJs,
    sourceMap: c.sourceMap,
    sdkVersion: c.sdkVersion,
    sourceHash: c.sourceHash,
  };
}

/** A new tenant with no configuration, the seeded admin its admin; returns its id and slug. */
async function emptyTenant(): Promise<{ id: string; slug: string }> {
  const id = randomUUID();
  const slug = `t-${randomBytes(4).toString('hex')}`;
  await withTenant(ctx.owner.db, id, async (tx) => {
    await tx.insert(tenant).values({ id, slug, name: slug, settings: {}, createdAt: new Date() });
    await tx.insert(membership).values({ tenantId: id, userId: U.admin, role: 'admin' });
  });
  return { id, slug };
}

async function preview(into: { id: string; slug: string }, bytes: Uint8Array) {
  const key = await stage(into.id, 'config_bundle', bytes);
  const r = await gql(ctx.yoga, PREVIEW, await as('admin', into.slug), { k: key });
  return {
    key,
    body: r.body as {
      data?: { previewConfigImport: { diffHash: string; changes: Change[] } };
      errors?: { message: string; extensions: { code: string } }[];
    },
  };
}
async function apply(into: { slug: string }, key: string, hash: string) {
  const r = await gql(ctx.yoga, APPLY, await as('admin', into.slug), { k: key, h: hash });
  expect(r.body.errors).toBeUndefined();
  return r.body.data.applyConfigImport as {
    run: { id: string; status: string } | null;
    errors: { field: string[]; code: string; message: string }[];
  };
}
/** Previews then applies with the preview's hash; both must succeed. */
async function importInto(into: { id: string; slug: string }, bytes: Uint8Array) {
  const { key, body } = await preview(into, bytes);
  expect(body.errors).toBeUndefined();
  const result = await apply(into, key, body.data?.previewConfigImport.diffHash ?? '');
  expect(result.errors).toEqual([]);
  expect(result.run).toMatchObject({ status: 'OK' });
  return body.data?.previewConfigImport as { diffHash: string; changes: Change[] };
}

const storedVersions = async (tenantId: string, code: string) =>
  (await rows(
    tenantId,
    sql`select v.id, v.version, v.status, v.source, v.compiled_js, v.source_map, v.sdk_version, v.source_hash
        from mapping_version v join mapping m on m.id = v.mapping_id
        where m.code = ${code} order by v.version`,
  )) as {
    id: string;
    version: number;
    status: string;
    source: string;
    compiled_js: string | null;
    source_map: string | null;
    sdk_version: string;
    source_hash: string;
  }[];
const asStored = (c: Awaited<ReturnType<typeof compiled>>) => ({
  compiled_js: c.compiledJs,
  source_map: c.sourceMap,
  sdk_version: c.sdkVersion,
  source_hash: c.sourceHash,
});
const auditText = async (tenantId: string) =>
  JSON.stringify(
    await rows(
      tenantId,
      sql`select before, after from audit_event where action = 'applyConfigImport'`,
    ),
  );
const mappingCount = async (tenantId: string) =>
  Number((await rows(tenantId, sql`select count(*) as n from mapping_version`))[0]?.n);

async function archiveOf(tenantId: string, bundleId: string): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of await ctx.blobs.get(`t/${tenantId}/bundles/${bundleId}.zip`)) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** Rebuilds a well-formed archive (fresh manifest checksums) after `edit` changed its content. */
function rebuilt(bytes: Uint8Array, edit: (mappings: BundleMapping[]) => void): Uint8Array {
  const read = readBundleArchive(bytes);
  if (!read.ok) throw new Error(read.message);
  const content = structuredClone(read.content) as BundleContent;
  edit(content.mappings as unknown as BundleMapping[]);
  const { sourceTenant, sourceEnv, exportedAt, scope } = read.manifest;
  const meta = { bundleId: randomUUID(), sourceTenant, sourceEnv, exportedAt, scope };
  const out = buildBundleArchive(content, meta);
  expect(readBundleArchive(out.bytes).ok).toBe(true);
  return out.bytes;
}

/** Runs a published mapping bundle in the QuickJS sandbox, as the translate stage does. */
async function translate(bundle: ScriptBundle): Promise<string> {
  const session = await createQuickJsRuntime().open(DEFAULT_SCRIPT_LIMITS);
  try {
    const result = await session.run(
      bundle,
      {
        artifactId: randomUUID(),
        document: { editype: 'json', messageType: 'acme_order_v1', tree: {} },
        context: {
          route: { code: 'R' },
          partners: {
            from: { code: 'A', name: 'A', attributes: {} },
            to: { code: 'B', name: 'B', attributes: {} },
          },
          envelope: { test: false },
        },
        chainDepth: 0,
        randomSeed: 'wp538',
      },
      fakeScriptHost(),
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    return JSON.stringify(result.outputs);
  } finally {
    await session.close();
  }
}

const CODE = `RECOMPILE-${randomBytes(3).toString('hex')}`;
/** acme's export of the mapping, saved and published through the API, and a rule using it. */
let exported: Uint8Array;
let fresh: Awaited<ReturnType<typeof compiled>>;
let freshDraft: Awaited<ReturnType<typeof compiled>>;
let tamper: Awaited<ReturnType<typeof compiled>>;

/** `exported` with every compiled field of version 1 tampered, and a tampered draft added. */
const tampered = () =>
  rebuilt(exported, ([m]) => {
    if (m === undefined) throw new Error('no mapping in the export');
    const v1 = m.versions[0] as Version;
    m.versions[0] = {
      ...v1,
      compiledJs: tamper.compiledJs,
      sourceMap: tamper.sourceMap,
      sdkVersion: '9.9.9-tampered',
    };
    m.draft = {
      version: 2,
      source: DRAFT_SOURCE,
      compiledJs: tamper.compiledJs,
      sourceMap: tamper.sourceMap,
      sdkVersion: '9.9.9-tampered',
      sourceHash: sourceHash(DRAFT_SOURCE),
      notes: null,
    };
  });

beforeAll(async () => {
  ctx = await startConfigEnv(env, 'spur_wp538');
  [fresh, freshDraft, tamper] = await Promise.all([
    compiled(SOURCE),
    compiled(DRAFT_SOURCE),
    compiled(mappingSource(TAMPER_MARKER)),
  ]);
  const dev = await as('developer');
  const saved = await gql(ctx.yoga, SAVE, dev, {
    input: {
      code: CODE,
      name: 'Recompiled',
      fromEditype: 'JSON',
      fromMessageType: 'acme_order_v1',
      toEditype: 'JSON',
      toMessageType: 'acme_order_v1',
      source: SOURCE,
    },
  });
  expect(saved.body.data.saveMappingDraft.errors).toEqual([]);
  const mappingId = saved.body.data.saveMappingDraft.mapping.id as string;
  const published = await gql(ctx.yoga, PUBLISH, await as('admin'), {
    mappingId,
    overrideReason: 'no test cases in this test',
  });
  expect(published.body.data.publishMapping.errors).toEqual([]);
  const rule = await gql(ctx.yoga, RULE, dev, {
    input: { fromEditype: 'JSON', fromMessageType: 'acme_order_v1', mappingId },
  });
  expect(rule.body.data.upsertTranslationRule.errors).toEqual([]);
  const ruleId = rule.body.data.upsertTranslationRule.translationRule.id as string;
  const out = await gql(ctx.yoga, EXPORT, await as('admin'), {
    scope: { mappingIds: [mappingId], ruleIds: [ruleId] },
  });
  expect(out.body.data.exportConfig.errors).toEqual([]);
  exported = await archiveOf(T.acme, out.body.data.exportConfig.bundle.id);
}, 120_000);
afterAll(async () => {
  await ctx?.close();
});

describe('WP-538 AC1 AC2 AC8 a tampered bundle stores the fresh compile and never runs its script', () => {
  let target: { id: string; slug: string };
  let diff: { diffHash: string; changes: Change[] };

  beforeAll(async () => {
    target = await emptyTenant();
    diff = await importInto(target, tampered());
  }, 60_000);

  it('Q-655 REQ-SCR-001 AC1 the published version and the draft store compileMapping of their source', async () => {
    const stored = await storedVersions(target.id, CODE);
    expect(stored.map((v) => `${v.version} ${v.status}`)).toEqual(['1 published', '2 draft']);
    expect(stored[0]).toMatchObject({ source: SOURCE, ...asStored(fresh) });
    expect(stored[1]).toMatchObject({ source: DRAFT_SOURCE, ...asStored(freshDraft) });
  });

  it('Q-655 REQ-SEC-003 AC2 no stored row, snapshot, preview or audit value holds the tampered script', async () => {
    const all = JSON.stringify(await rows(target.id, sql`select * from mapping_version`));
    expect(all).not.toContain(TAMPER_MARKER);
    expect(all).not.toContain('9.9.9-tampered');
    const snapshot = await ctx.snapshots.current(target.id);
    expect(JSON.stringify(snapshot)).not.toContain(TAMPER_MARKER);
    expect(JSON.stringify(diff.changes)).not.toContain(TAMPER_MARKER);
    expect(await auditText(target.id)).not.toContain(TAMPER_MARKER);
  });

  it('Q-655 REQ-SEC-003 AC2 translating with the imported version gives the source output, never the marker', async () => {
    const snapshot = await ctx.snapshots.current(target.id);
    const found = snapshot.mappingBundles.find((b) => b.code === CODE);
    if (found === undefined) throw new Error('the snapshot has no bundle of the mapping');
    expect(found).toMatchObject({ version: 1, compiledJs: fresh.compiledJs });
    const bundle: ScriptBundle = { ...found, kind: 'mapping' };
    const output = await translate(bundle);
    expect(output).toContain(SOURCE_MARKER);
    expect(output).not.toContain(TAMPER_MARKER);
    // The tampered script would have produced the marker.
    const evil = await translate({ ...bundle, compiledJs: tamper.compiledJs });
    expect(evil).toContain(TAMPER_MARKER);
  });

  it('REQ-CON-008 REQ-API-008 AC8 no log line or audit value holds the source or a script', async () => {
    const audited = await auditText(target.id);
    expect(audited).not.toContain(SOURCE_MARKER);
    expect(audited).not.toContain(fresh.compiledJs.slice(0, 40));
    const logged = JSON.stringify(ctx.logger.lines);
    expect(logged).not.toContain(SOURCE_MARKER);
    expect(logged).not.toContain(TAMPER_MARKER);
  });
});

describe('WP-538 AC3 AC8 a source that does not compile refuses the bundle', () => {
  const cases: [string, (m: BundleMapping) => void, RegExp][] = [
    [
      'a published version with a syntax error',
      (m) => {
        const source = `export default {\n  ${SOURCE_MARKER}: (\n`;
        m.versions[0] = { ...(m.versions[0] as Version), source, sourceHash: sourceHash(source) };
      },
      new RegExp(`^mappings ${CODE} version 1 does not compile at line \\d+ column \\d+$`),
    ],
    [
      'a published version importing node:fs',
      (m) => {
        const source = `import fs from 'node:fs';\nexport default '${SOURCE_MARKER}' + fs;\n`;
        m.versions[0] = { ...(m.versions[0] as Version), source, sourceHash: sourceHash(source) };
      },
      new RegExp(`^mappings ${CODE} version 1 does not compile at line 1 column 16$`),
    ],
    [
      'a draft with a syntax error',
      (m) => {
        const source = `${SOURCE}\nconst ${SOURCE_MARKER} = (;\n`;
        m.draft = {
          ...(m.versions[0] as Version),
          version: 2,
          source,
          compiledJs: tamper.compiledJs,
          sourceHash: sourceHash(source),
        };
      },
      new RegExp(`^mappings ${CODE} draft version 2 does not compile at line \\d+ column \\d+$`),
    ],
  ];

  it.each(cases)(
    'Q-656 REQ-SCR-001 AC3 WP-720 AC2 %s previews, then ends the apply run error naming it; nothing is written',
    async (_, edit, message) => {
      const target = await emptyTenant();
      const bytes = rebuilt(exported, ([m]) => edit(m as BundleMapping));
      // WP-720 deliverable 4 (Q-750 point 2): the preview no longer compiles.
      const { key, body } = await preview(target, bytes);
      expect(body.errors).toBeUndefined();
      const hash = body.data?.previewConfigImport.diffHash ?? '';
      const result = await apply(target, key, hash);
      expect(result.errors).toEqual([]);
      expect(result.run).toMatchObject({ status: 'ERROR' });
      expect(await mappingCount(target.id)).toBe(0);
      // SPEC-Q-898: the reason is audited on the run, naming the version, never the source.
      const audits = await rows(
        target.id,
        sql`select entity_id, after from audit_event where action = 'applyConfigImport'`,
      );
      expect(audits).toEqual([
        {
          entity_id: result.run?.id,
          after: expect.objectContaining({
            status: 'error',
            reason: expect.stringMatching(message),
          }),
        },
      ]);
      // AC8: neither the message, the logs nor the audit log hold the source or the script.
      const logged = JSON.stringify(ctx.logger.lines);
      expect(logged).not.toContain(SOURCE_MARKER);
      expect(logged).not.toContain(TAMPER_MARKER);
    },
  );
});

describe('WP-538 AC5 AC6 AC7 preview, hash and round trip', () => {
  it('WP-719 AC5 Q-749 point 2 a preview hashed over the source, as before WP-719, cannot be applied; it answers the hash-mismatch error', async () => {
    const target = await emptyTenant();
    const read = readBundleArchive(exported);
    if (!read.ok) throw new Error(read.message);
    const { core } = splitMappingExtras(
      parseBundleEntities(read.content, { testFileMaxBytes: TEST_FILE_MAX_BYTES }),
    );
    const empty = Object.fromEntries(
      Object.keys(core).map((k) => [k, []]),
    ) as unknown as BundleContent;
    // The changes and hash a preview gave before WP-719: mapping versions with their source.
    const before = configDiff(core as unknown as BundleContent, empty, read.manifest.scope);
    const { key, body } = await preview(target, exported);
    expect(body.errors).toBeUndefined();
    const diff = body.data?.previewConfigImport as { diffHash: string; changes: Change[] };
    expect(before).toHaveLength(2);
    expect(diff.changes).toHaveLength(2);
    const oldHash = diffHashOf(before);
    expect(diff.diffHash).not.toBe(oldHash);
    expect(await apply(target, key, oldHash)).toEqual({
      run: null,
      errors: [
        {
          field: ['expectedDiffHash'],
          code: 'CONFLICT',
          message: 'The configuration changed since the preview; preview again',
        },
      ],
    });
    // A fresh preview's hash applies.
    expect((await apply(target, key, diff.diffHash)).errors).toEqual([]);
  });

  it('Q-655 REQ-API-009 AC6 bundles differing only in compiled fields give the same changes and hash', async () => {
    const target = await emptyTenant();
    const plain = await preview(target, exported);
    const edited = rebuilt(exported, ([m]) => {
      const v1 = (m as BundleMapping).versions[0] as Version;
      (m as BundleMapping).versions[0] = {
        ...v1,
        compiledJs: null,
        sourceMap: null,
        sdkVersion: '0.0.1',
      };
    });
    const odd = await preview(target, edited);
    expect(odd.body.errors).toBeUndefined();
    expect(odd.body.data).toEqual(plain.body.data);
    const changedSource = rebuilt(exported, ([m]) => {
      const source = `${SOURCE}// changed\n`;
      const v1 = (m as BundleMapping).versions[0] as Version;
      (m as BundleMapping).versions[0] = { ...v1, source, sourceHash: sourceHash(source) };
    });
    const other = await preview(target, changedSource);
    expect(other.body.data?.previewConfigImport.diffHash).not.toBe(
      plain.body.data?.previewConfigImport.diffHash,
    );
    // Applying the edited bundle with the plain preview's hash succeeds.
    const result = await apply(
      target,
      odd.key,
      plain.body.data?.previewConfigImport.diffHash ?? '',
    );
    expect(result.errors).toEqual([]);
    expect((await storedVersions(target.id, CODE))[0]).toMatchObject(asStored(fresh));
  });

  it('Q-655 REQ-SCR-001 AC7 an export imports into an empty tenant with byte-equal scripts', async () => {
    const target = await emptyTenant();
    await importInto(target, exported);
    const [source] = await storedVersions(T.acme, CODE);
    const [copy] = await storedVersions(target.id, CODE);
    expect(copy?.compiled_js).toBe(source?.compiled_js);
    expect(copy?.source_map).toBe(source?.source_map);
    expect(copy?.sdk_version).toBe(source?.sdk_version);
  });

  it('Q-655 AC7 a bundle made by another compiler release imports and stores the fresh compile', async () => {
    const target = await emptyTenant();
    const older = rebuilt(exported, ([m]) => {
      const v1 = (m as BundleMapping).versions[0] as Version;
      (m as BundleMapping).versions[0] = {
        ...v1,
        compiledJs: `${v1.compiledJs}\n// older esbuild`,
        sdkVersion: '0.0.0-older',
      };
    });
    await importInto(target, older);
    expect((await storedVersions(target.id, CODE))[0]).toMatchObject(asStored(fresh));
  });
});

describe('WP-538 AC11 versions the target holds as published are never rewritten', () => {
  it('Q-217 point 2 AC11 a tampered bundle leaves the target published version as it is', async () => {
    const target = await emptyTenant();
    await importInto(target, exported);
    const [before] = await storedVersions(target.id, CODE);
    const again = await preview(target, tampered());
    expect(again.body.errors).toBeUndefined();
    // Only the draft is new; version 1 is the target's.
    expect(
      again.body.data?.previewConfigImport.changes.map((c) => `${c.action} ${c.entityType}`),
    ).toEqual(['CREATE mappingVersion']);
    const result = await apply(
      target,
      again.key,
      again.body.data?.previewConfigImport.diffHash ?? '',
    );
    expect(result.errors).toEqual([]);
    const after = await storedVersions(target.id, CODE);
    expect(after[0]).toEqual(before);
  });

  it('SPEC-Q-660 AC11 a target version compiled by an older release is kept and not refused', async () => {
    const target = await emptyTenant();
    await importInto(target, exported);
    await withTenant(ctx.owner.db, target.id, (tx) =>
      tx.execute(
        sql`update mapping_version set compiled_js = compiled_js || '\n// older', sdk_version = '0.0.0-older' where status = 'published'`,
      ),
    );
    const [before] = await storedVersions(target.id, CODE);
    const again = await preview(target, exported);
    expect(again.body.errors).toBeUndefined();
    expect(again.body.data?.previewConfigImport.changes).toEqual([]);
    const result = await apply(
      target,
      again.key,
      again.body.data?.previewConfigImport.diffHash ?? '',
    );
    expect(result.errors).toEqual([]);
    expect((await storedVersions(target.id, CODE))[0]).toEqual(before);
  });

  it('Q-217 point 2 AC11 a version with another source than the target published one is still refused', async () => {
    const target = await emptyTenant();
    await importInto(target, exported);
    const changed = rebuilt(exported, ([m]) => {
      const source = `${SOURCE}// changed\n`;
      const v1 = (m as BundleMapping).versions[0] as Version;
      (m as BundleMapping).versions[0] = { ...v1, source, sourceHash: sourceHash(source) };
    });
    const { body } = await preview(target, changed);
    expect(codes(body)).toEqual(['BAD_USER_INPUT']);
    expect(body.errors?.[0]?.message).toBe(
      `Mapping ${CODE} version 1 differs from the published version in this tenant`,
    );
  });

  it('Q-660 a target draft compiled by an older release is the same draft and is kept', async () => {
    const target = await emptyTenant();
    await importInto(target, tampered());
    await withTenant(ctx.owner.db, target.id, (tx) =>
      tx.execute(
        sql`update mapping_version set compiled_js = compiled_js || '\n// older', sdk_version = '0.0.0-older' where status = 'draft'`,
      ),
    );
    const before = await storedVersions(target.id, CODE);
    expect(before[1]?.sdk_version).toBe('0.0.0-older');
    const again = await preview(target, tampered());
    expect(again.body.errors).toBeUndefined();
    expect(again.body.data?.previewConfigImport.changes).toEqual([]);
    const result = await apply(
      target,
      again.key,
      again.body.data?.previewConfigImport.diffHash ?? '',
    );
    expect(result.errors).toEqual([]);
    expect(await storedVersions(target.id, CODE)).toEqual(before);
    // A draft with another source is still refused.
    const other = rebuilt(tampered(), ([m]) => {
      const source = `${DRAFT_SOURCE}// other\n`;
      const draft = (m as BundleMapping).draft as Version;
      (m as BundleMapping).draft = { ...draft, source, sourceHash: sourceHash(source) };
    });
    const refused = await preview(target, other);
    expect(codes(refused.body)).toEqual(['BAD_USER_INPUT']);
    expect(refused.body.errors?.[0]?.message).toContain('differs from the bundle');
  });
});
