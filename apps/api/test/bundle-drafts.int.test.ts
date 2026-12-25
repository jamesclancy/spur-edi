import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type BundleContent, buildBundleArchive, readBundleArchive } from '@spur/domain';
import { compileMapping } from '@spur/script-runtime';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { TEST_FILE_MAX_BYTES } from '../src/sources/mappings.ts';
import { type ConfigEnv, codes, headersFor, probes, startConfigEnv, T, U } from './config-env.ts';
import { gql } from './fakes.ts';

// WP-537 (Q-526, Q-582): a config bundle carries a mapping's draft version and its test cases
// with their input and expected bytes, and the import writes them, so a developer can publish the
// draft. Against Testcontainers Postgres, the memory blob store, the real WP-201 compiler and the
// WP-205 test bench (config-env.ts). The mapping and cases are the orders-bench fixture.
const env = inject('env');
let ctx: ConfigEnv;
const as = headersFor(env);
const { rows, stage } = probes(() => ctx);
const bench = new URL('../../../packages/test-fixtures/mappings/orders-bench/', import.meta.url);
const benchFile = (path: string) => readFileSync(new URL(path, bench));
const SOURCE = benchFile('mapping.ts').toString('utf8');
const DRAFT_SOURCE = `${SOURCE}\n// draft from the bundle\n`;
const PASS_INPUT = benchFile('cases/pass/input.edi');
const PASS_EXPECTED = benchFile('cases/pass/expected.json');
const PASS_CTX = JSON.parse(benchFile('cases/pass/ctx.json').toString('utf8'));

const PREVIEW = `mutation ($k: String!) {
  previewConfigImport(uploadKey: $k) { diffHash changes { entityType code action before after } }
}`;
const APPLY = `mutation ($k: String!, $h: String!) {
  applyConfigImport(uploadKey: $k, expectedDiffHash: $h) {
    run { id status counts { ok error } }
    errors { field code message }
  }
}`;
const PUBLISH = `mutation ($mappingId: ID!) {
  publishMapping(mappingId: $mappingId) {
    mapping { id currentVersion { version status } draft { id } }
    errors { field code message }
  }
}`;

type Change = { entityType: string; code: string; action: string; before: unknown; after: unknown };

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

async function versionOf(source: string, version: number) {
  const compiled = await compileMapping({ entry: { path: 'mapping.ts', source } });
  if (!compiled.ok) throw new Error('the bench mapping does not compile');
  return {
    version,
    source,
    compiledJs: compiled.compiledJs,
    sourceMap: compiled.sourceMap,
    sdkVersion: compiled.sdkVersion,
    sourceHash: compiled.sourceHash,
    notes: null,
  };
}

const passCase = (name: string, expected: Uint8Array = PASS_EXPECTED) => ({
  name,
  ctxFixture: PASS_CTX,
  input: b64(PASS_INPUT),
  expected: b64(expected),
});

/** A selected bundle holding one bench mapping: published version 1 and what `extra` adds. */
async function bundleOf(code: string, extra: Record<string, unknown> = {}): Promise<Uint8Array> {
  const content = {
    partners: [],
    partnerGroups: [],
    envelopeProfiles: [],
    channels: [],
    routes: [],
    rules: [],
    grammars: [],
    mappings: [
      {
        code,
        name: 'Orders to JSON',
        fromEditype: 'edifact',
        fromMessageType: 'ORDERS_D96A',
        toEditype: 'json',
        toMessageType: 'acme_order_v1',
        currentVersion: 1,
        versions: [await versionOf(SOURCE, 1)],
        ...extra,
      },
    ],
    codeLists: [],
  } as unknown as BundleContent;
  const meta = {
    bundleId: randomUUID(),
    sourceTenant: 'source',
    sourceEnv: 'test',
    exportedAt: new Date().toISOString(),
    scope: 'selected' as const,
  };
  return buildBundleArchive(content, meta).bytes;
}

const uniqueCode = (prefix: string) => `${prefix}-${randomBytes(3).toString('hex')}`;
const stageBundle = (bytes: Uint8Array) => stage(T.acme, 'config_bundle', bytes);

async function preview(key: string) {
  const r = await gql(ctx.yoga, PREVIEW, await as('admin'), { k: key });
  return r.body as {
    data?: { previewConfigImport: { diffHash: string; changes: Change[] } };
    errors?: { message: string; extensions: { code: string } }[];
  };
}
async function apply(key: string, hash: string) {
  const r = await gql(ctx.yoga, APPLY, await as('admin'), { k: key, h: hash });
  expect(r.body.errors).toBeUndefined();
  return r.body.data.applyConfigImport as {
    run: { id: string; status: string; counts: { ok: number } } | null;
    errors: { field: string[]; code: string; message: string }[];
  };
}

async function blobText(key: string): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of await ctx.blobs.get(key)) chunks.push(Buffer.from(chunk as Uint8Array));
  return new Uint8Array(Buffer.concat(chunks));
}

const mappingRow = async (code: string) =>
  (await rows(T.acme, sql`select id, current_version_id from mapping where code = ${code}`))[0] as
    | { id: string; current_version_id: string | null }
    | undefined;
const versionsOf = async (mappingId: string) =>
  (await rows(
    T.acme,
    sql`select version, status, source, created_by from mapping_version where mapping_id = ${mappingId} order by version`,
  )) as { version: number; status: string; source: string; created_by: string }[];
const casesOf = async (mappingId: string) =>
  (await rows(
    T.acme,
    sql`select id, name, ctx_fixture, input_blob_key, expected_blob_key from mapping_test_case where mapping_id = ${mappingId} order by name`,
  )) as {
    id: string;
    name: string;
    ctx_fixture: unknown;
    input_blob_key: string;
    expected_blob_key: string;
  }[];
const auditCount = async () =>
  Number((await rows(T.acme, sql`select count(*) as n from audit_event`))[0]?.n);

beforeAll(async () => {
  ctx = await startConfigEnv(env, 'spur_wp537');
});
afterAll(async () => {
  await ctx?.close();
});

describe('WP-537 Q-526 a bundle carries a draft and two test cases with bytes', () => {
  const code = uniqueCode('BENCH');
  let key: string;
  let bundle: Uint8Array;
  let diffHash: string;
  let changes: Change[];

  beforeAll(async () => {
    bundle = await bundleOf(code, {
      draft: await versionOf(DRAFT_SOURCE, 2),
      testCases: [passCase('pass'), passCase('pass-again')],
    });
    key = await stageBundle(bundle);
    const body = await preview(key);
    expect(body.errors).toBeUndefined();
    ({ diffHash, changes } = body.data?.previewConfigImport ?? { diffHash: '', changes: [] });
  }, 60_000);

  it('Q-526 REQ-API-009 AC7 the preview lists the draft and the test cases as changes of the mapping', async () => {
    expect(changes.map((c) => `${c.action} ${c.entityType} ${c.code}`)).toEqual([
      `CREATE mapping ${code}`,
      `CREATE mappingVersion ${code}`,
      `CREATE mappingTestCase ${code}/pass`,
      `CREATE mappingTestCase ${code}/pass-again`,
    ]);
    const draft = changes[1];
    expect(draft?.after).toMatchObject({
      mapping: code,
      version: 2,
      status: 'draft',
      sourceHash: sha(DRAFT_SOURCE),
    });
    expect(changes[2]?.after).toMatchObject({
      mapping: code,
      name: 'pass',
      ctxFixture: PASS_CTX,
      input: { bytes: PASS_INPUT.byteLength, sha256: sha(PASS_INPUT) },
      expected: { bytes: PASS_EXPECTED.byteLength, sha256: sha(PASS_EXPECTED) },
    });
    // REQ-CON-008: the preview shows hashes and sizes, never the draft source or file bytes.
    const shown = JSON.stringify(changes.slice(1));
    expect(shown).not.toContain(b64(PASS_INPUT));
    expect(shown).not.toContain('draft from the bundle');
    // The preview writes nothing.
    expect(await mappingRow(code)).toBeUndefined();
  });

  it('Q-526 REQ-SCR-011 AC1 AC5 AC8 apply writes one draft and two test cases whose bytes equal the bundle', async () => {
    const puts = vi.spyOn(ctx.blobs, 'put');
    const audits = await auditCount();
    const result = await apply(key, diffHash);
    expect(result.errors).toEqual([]);
    expect(result.run).toMatchObject({ status: 'OK', counts: { ok: 4 } });
    const m = await mappingRow(code);
    expect(m).toBeDefined();
    const versions = await versionsOf(m?.id as string);
    expect(versions.map((v) => `${v.version} ${v.status}`)).toEqual(['1 published', '2 draft']);
    // The importing admin is the draft's author.
    expect(versions[1]).toMatchObject({ source: DRAFT_SOURCE, created_by: U.admin });
    const cases = await casesOf(m?.id as string);
    expect(cases.map((c) => c.name)).toEqual(['pass', 'pass-again']);
    for (const c of cases) {
      expect(c.ctx_fixture).toEqual(PASS_CTX);
      // REQ-BLOB-001, Q-073: new write-once keys under the mapping's test folder.
      expect(c.input_blob_key).toMatch(new RegExp(`^t/${T.acme}/tests/${m?.id}/${c.id}/input/`));
      expect(c.expected_blob_key).toMatch(
        new RegExp(`^t/${T.acme}/tests/${m?.id}/${c.id}/expected/`),
      );
      expect(Buffer.from(await blobText(c.input_blob_key))).toEqual(PASS_INPUT);
      expect(Buffer.from(await blobText(c.expected_blob_key))).toEqual(PASS_EXPECTED);
    }
    expect(puts.mock.calls.filter(([k]) => k.includes('/tests/'))).toHaveLength(4);
    puts.mockRestore();

    // REQ-API-008: one audit entry per change written and one for the import.
    expect(await auditCount()).toBe(audits + 5);
    const written = (await rows(
      T.acme,
      sql`select entity_type, entity_id, before, after from audit_event where action = 'applyConfigImport' and entity_type in ('mapping_version', 'mapping_test_case') and (after->>'mapping') = ${code} order by entity_type`,
    )) as { entity_type: string; entity_id: string; before: unknown; after: unknown }[];
    expect(written.map((w) => w.entity_type)).toEqual([
      'mapping_test_case',
      'mapping_test_case',
      'mapping_version',
    ]);
    expect(new Set(written.map((w) => w.entity_id))).toEqual(
      new Set([...cases.map((c) => c.id), (await draftIdOf(m?.id as string)) as string]),
    );
    // REQ-CON-008: no audit value or log line holds a test file or the draft source.
    const audited = JSON.stringify(written);
    expect(audited).not.toContain(b64(PASS_INPUT));
    expect(audited).not.toContain(b64(PASS_EXPECTED));
    expect(audited).not.toContain('draft from the bundle');
    const logged = JSON.stringify(ctx.logger.lines);
    expect(logged).not.toContain(b64(PASS_INPUT));
    expect(logged).not.toContain('draft from the bundle');
  });

  it('Q-526 Q-217 point 2 a second preview leaves the identical draft and test cases as they are', async () => {
    const body = await preview(await stageBundle(bundle));
    expect(body.errors).toBeUndefined();
    expect(body.data?.previewConfigImport.changes).toEqual([]);
  });

  it('Q-526 REQ-SCR-011 AC2 an imported draft with passing test cases is published by a developer, never by an operator', async () => {
    const m = await mappingRow(code);
    const operator = await gql(ctx.yoga, PUBLISH, await as('operator'), { mappingId: m?.id });
    expect(codes(operator.body)).toEqual(['FORBIDDEN']);
    const r = await gql(ctx.yoga, PUBLISH, await as('developer'), { mappingId: m?.id });
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.publishMapping).toMatchObject({
      errors: [],
      mapping: { currentVersion: { version: 2, status: 'PUBLISHED' }, draft: null },
    });
  });

  it('SPEC-Q-572 AC6 export writes no draft and no test case bytes', async () => {
    const m = await mappingRow(code);
    const exported = await gql(
      ctx.yoga,
      `mutation ($scope: ConfigScopeInput!) { exportConfig(scope: $scope) { bundle { id } errors { code } } }`,
      await as('admin'),
      {
        scope: {
          all: false,
          partnerIds: [],
          channelIds: [],
          routeIds: [],
          ruleIds: [],
          grammarIds: [],
          mappingIds: [m?.id],
          codeListIds: [],
        },
      },
    );
    expect(exported.body.errors).toBeUndefined();
    const id = exported.body.data.exportConfig.bundle.id as string;
    const read = readBundleArchive(await blobText(`t/${T.acme}/bundles/${id}.zip`));
    if (!read.ok) throw new Error(read.message);
    const [mapping] = read.content.mappings;
    expect(mapping).not.toHaveProperty('draft');
    expect(mapping?.testCases).toEqual([
      { name: 'pass', ctxFixture: PASS_CTX },
      { name: 'pass-again', ctxFixture: PASS_CTX },
    ]);
  });
});

const draftIdOf = async (mappingId: string) =>
  (
    (await rows(
      T.acme,
      sql`select id from mapping_version where mapping_id = ${mappingId} and status = 'draft'`,
    )) as { id: string }[]
  )[0]?.id;

/** The import is refused at preview and apply with CONFIG_INVALID; nothing is written. */
async function expectRefused(bytes: Uint8Array, message: string, mappingCode: string) {
  const puts = vi.spyOn(ctx.blobs, 'put');
  const key = await stageBundle(bytes);
  const before = { audits: await auditCount(), mapping: await mappingRow(mappingCode) };
  const body = await preview(key);
  expect(body.errors).toMatchObject([
    { message: expect.stringContaining(message), extensions: { code: 'BAD_USER_INPUT' } },
  ]);
  const result = await apply(key, 'h');
  expect(result).toEqual({
    run: null,
    errors: [
      { field: ['uploadKey'], code: 'CONFIG_INVALID', message: expect.stringContaining(message) },
    ],
  });
  // Nothing written: no row, no audit entry, no blob beyond the staged bundle.
  expect(puts.mock.calls.filter(([k]) => !k.includes('/uploads/'))).toEqual([]);
  puts.mockRestore();
  expect(await auditCount()).toBe(before.audits);
  expect(await mappingRow(mappingCode)).toEqual(before.mapping);
}

describe('WP-537 Q-217 point 2 AC4 a draft that differs from the target draft', () => {
  it('Q-526 Q-217 point 2 AC4 a bundle whose draft differs from the target draft is refused naming the mapping; no blob is written', async () => {
    const code = uniqueCode('DRAFTED');
    // The target gets the mapping with a draft of its own.
    const first = await bundleOf(code, { draft: await versionOf(DRAFT_SOURCE, 2) });
    const key = await stageBundle(first);
    const body = await preview(key);
    expect((await apply(key, body.data?.previewConfigImport.diffHash ?? '')).errors).toEqual([]);
    const m = await mappingRow(code);
    const versionsBefore = await versionsOf(m?.id as string);
    const other = await bundleOf(code, {
      draft: await versionOf(`${SOURCE}\n// another draft\n`, 2),
      testCases: [passCase('pass')],
    });
    await expectRefused(other, `mappings ${code}`, code);
    expect(await versionsOf(m?.id as string)).toEqual(versionsBefore);
    expect(await casesOf(m?.id as string)).toEqual([]);
  });

  it('Q-526 a test case with the name of a target test case and other bytes is refused', async () => {
    const code = uniqueCode('CASED');
    const first = await bundleOf(code, { testCases: [passCase('pass')] });
    const key = await stageBundle(first);
    const body = await preview(key);
    expect((await apply(key, body.data?.previewConfigImport.diffHash ?? '')).errors).toEqual([]);
    const m = await mappingRow(code);
    const casesBefore = await casesOf(m?.id as string);
    expect(casesBefore).toHaveLength(1);
    const other = await bundleOf(code, {
      testCases: [passCase('pass', new TextEncoder().encode('{"other":true}'))],
    });
    await expectRefused(other, `mappings ${code} test case pass`, code);
    expect(await casesOf(m?.id as string)).toEqual(casesBefore);
  });
});

describe('WP-537 REQ-SEC-003 Q-217 point 5 AC5 bad drafts and test files are refused before any write', () => {
  it('REQ-SEC-003 AC5 a draft whose sourceHash does not match its source', async () => {
    const code = uniqueCode('BADHASH');
    const draft = { ...(await versionOf(DRAFT_SOURCE, 2)), sourceHash: 'f'.repeat(64) };
    await expectRefused(await bundleOf(code, { draft }), `mappings ${code} draft version 2`, code);
  });

  it('Q-217 point 2 AC5 a draft version that is not above the published ones', async () => {
    const code = uniqueCode('LOWDRAFT');
    const draft = await versionOf(DRAFT_SOURCE, 1);
    await expectRefused(
      await bundleOf(code, { draft }),
      `mappings ${code} draft version 1 is not above every published version`,
      code,
    );
  });

  it('REQ-SEC-003 AC5 test case bytes over TEST_FILE_MAX_BYTES', async () => {
    const code = uniqueCode('BIGCASE');
    const big = new Uint8Array(TEST_FILE_MAX_BYTES + 1);
    await expectRefused(
      await bundleOf(code, { testCases: [passCase('big', big)] }),
      `mappings ${code} test case big: the expected file is larger than ${TEST_FILE_MAX_BYTES} bytes`,
      code,
    );
  }, 60_000);
});

describe('WP-537 REQ-API-009 AC7 the diff hash covers drafts and test cases', () => {
  it('REQ-API-009 AC7 a bundle with other test bytes gives another hash, and its apply with the first hash is stale', async () => {
    const code = uniqueCode('HASHED');
    const one = await stageBundle(await bundleOf(code, { testCases: [passCase('pass')] }));
    const two = await stageBundle(
      await bundleOf(code, {
        testCases: [passCase('pass', new TextEncoder().encode('{"other":true}'))],
      }),
    );
    const three = await stageBundle(
      await bundleOf(code, {
        draft: await versionOf(DRAFT_SOURCE, 2),
        testCases: [passCase('pass')],
      }),
    );
    const hashes = await Promise.all([one, two, three].map(async (k) => (await preview(k)).data));
    const [h1, h2, h3] = hashes.map((d) => d?.previewConfigImport.diffHash);
    expect(new Set([h1, h2, h3]).size).toBe(3);
    const puts = vi.spyOn(ctx.blobs, 'put');
    const stale = await apply(two, h1 as string);
    expect(stale).toMatchObject({ run: null, errors: [{ code: 'CONFLICT' }] });
    expect(puts.mock.calls.filter(([k]) => k.includes('/tests/'))).toEqual([]);
    puts.mockRestore();
    expect(await mappingRow(code)).toBeUndefined();
    expect((await apply(one, h1 as string)).errors).toEqual([]);
  });
});
