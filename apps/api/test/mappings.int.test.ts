import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SEED_IDS, withTenant } from '@spur/db';
import { mapping, translationRule } from '@spur/db/schema';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  type ConfigEnv,
  codes,
  headersFor,
  probes,
  type Role,
  startConfigEnv,
  T,
  U,
} from './config-env.ts';
import { gql } from './fakes.ts';

// WP-503 part 2 (mappings, test cases, testMapping, publishMapping) against Testcontainers
// Postgres, the memory blob store, the real WP-201 compiler, WP-205 test bench, QuickJS sandbox
// and codecs (config-env.ts). The mapping and cases are the orders-bench fixture: one passing
// case, one whose output differs and one that throws.
const env = inject('env');
let ctx: ConfigEnv;
const as = headersFor(env);
const { rows, snapshotVersion, auditCount, lastAudit, stage } = probes(() => ctx);
const bench = new URL('../../../packages/test-fixtures/mappings/orders-bench/', import.meta.url);
const benchFile = (path: string) => readFileSync(new URL(path, bench));
const SOURCE = benchFile('mapping.ts').toString('utf8');
const globexMapping = randomUUID();

beforeAll(async () => {
  ctx = await startConfigEnv(env, 'spur_wp503m');
  await withTenant(ctx.owner.db, T.globex, async (tx) => {
    await tx.insert(mapping).values({
      id: globexMapping,
      tenantId: T.globex,
      code: 'GLOBEX',
      name: 'Globex',
      fromEditype: 'edifact',
      fromMessageType: 'ORDERS_D96A',
      toEditype: 'json',
      toMessageType: 'acme_order_v1',
    });
  });
});
afterAll(async () => {
  await ctx?.close();
});

const MAPPING_FIELDS = `id code currentVersion { id version status } draft { id version status source }
  versions { id version status sourceHash } testCases { id name }`;
const SAVE = `mutation ($input: MappingDraftInput!) {
  saveMappingDraft(input: $input) { mapping { ${MAPPING_FIELDS} } errors { field code message } }
}`;
const CASE = `mutation ($input: MappingTestCaseInput!) {
  upsertMappingTestCase(input: $input) { testCase { id name ctxFixture } errors { field code message } }
}`;
const TEST = `mutation ($mappingId: ID!, $draft: Boolean!) {
  testMapping(mappingId: $mappingId, draft: $draft) {
    passed failed
    cases { testCase { id name } passed diff output error { code message file line column } }
    warnings { code severity path fieldAddr }
  }
}`;
const PUBLISH = `mutation ($mappingId: ID!, $notes: String, $overrideReason: String) {
  publishMapping(mappingId: $mappingId, notes: $notes, overrideReason: $overrideReason) {
    mapping { ${MAPPING_FIELDS} } errors { field code message }
  }
}`;

let counter = 0;
const uniqueCode = () => `ORD-${++counter}-${randomBytes(3).toString('hex')}`;
const draftInput = (source = SOURCE, extra: Record<string, unknown> = {}) => ({
  code: uniqueCode(),
  name: 'Orders to JSON',
  fromEditype: 'EDIFACT',
  fromMessageType: 'ORDERS_D96A',
  toEditype: 'JSON',
  toMessageType: 'acme_order_v1',
  source,
  ...extra,
});

type Payload = {
  mapping: {
    id: string;
    code: string;
    currentVersion: { id: string; version: number; status: string } | null;
    draft: { id: string; version: number; status: string; source: string } | null;
    versions: { id: string; version: number; status: string; sourceHash: string }[];
    testCases: { id: string; name: string }[];
  } | null;
  errors: { field: string[]; code: string; message: string }[];
};

async function save(input: Record<string, unknown>, role: Role = 'developer'): Promise<Payload> {
  const r = await gql(ctx.yoga, SAVE, await as(role), { input });
  expect(r.body.errors).toBeUndefined();
  return r.body.data.saveMappingDraft;
}

/** Adds a bench case (input, optional expected, fixture) to a mapping. */
async function addCase(mappingId: string, name: 'pass' | 'differs' | 'throws') {
  const input = await stage(T.acme, 'mapping_test_input', benchFile(`cases/${name}/input.edi`));
  const expected =
    name === 'throws'
      ? undefined
      : await stage(T.acme, 'mapping_test_expected', benchFile(`cases/${name}/expected.json`));
  const r = await gql(ctx.yoga, CASE, await as('developer'), {
    input: {
      mappingId,
      name,
      inputUploadKey: input,
      ...(expected ? { expectedUploadKey: expected } : {}),
      ctxFixture: JSON.parse(benchFile(`cases/${name}/ctx.json`).toString('utf8')),
    },
  });
  expect(r.body.data.upsertMappingTestCase.errors).toEqual([]);
  return r.body.data.upsertMappingTestCase.testCase.id as string;
}

/** A saved mapping with the given bench cases. */
async function mappingWith(cases: ('pass' | 'differs' | 'throws')[]) {
  const saved = await save(draftInput());
  expect(saved.errors).toEqual([]);
  const id = saved.mapping?.id as string;
  const caseIds: Record<string, string> = {};
  for (const c of cases) caseIds[c] = await addCase(id, c);
  return { id, caseIds };
}

const mappingCount = async (code: string) =>
  Number((await rows(T.acme, sql`select count(*) as n from mapping where code = ${code}`))[0]?.n);

describe('AC5 REQ-SCR-001 REQ-SEC-007 saveMappingDraft compiles the source', () => {
  it('REQ-SCR-001 a disallowed import returns a user error at its line and column and stores nothing', async () => {
    const input = draftInput(`import { readFileSync } from 'node:fs';\n${SOURCE}`);
    const payload = await save(input);
    expect(payload.mapping).toBeNull();
    expect(payload.errors).toEqual([
      expect.objectContaining({
        field: ['input', 'source', '1', expect.any(String)],
        code: 'MAPPING_ERROR',
      }),
    ]);
    expect(await mappingCount(input.code)).toBe(0);
  });

  it('REQ-SCR-001 a syntax error returns a user error with its line and column', async () => {
    const input = draftInput('export default {\n  map(inn, ctx) {\n    return (\n  },\n};\n');
    const payload = await save(input);
    expect(payload.mapping).toBeNull();
    const [error] = payload.errors;
    expect(error?.field?.slice(0, 2)).toEqual(['input', 'source']);
    expect(Number(error?.field?.[2])).toBeGreaterThanOrEqual(3);
    expect(Number(error?.field?.[3])).toBeGreaterThan(0);
    expect(await mappingCount(input.code)).toBe(0);
  });

  it('REQ-SEC-007 a source over 1 MB is refused and stores no compiled bundle', async () => {
    const input = draftInput(`${SOURCE}\n// ${'x'.repeat(1024 * 1024)}\n`);
    const payload = await save(input);
    expect(payload.mapping).toBeNull();
    expect(payload.errors).toEqual([
      expect.objectContaining({
        field: ['input', 'source', '1', '1'],
        message: expect.stringContaining('limit'),
      }),
    ]);
    expect(await mappingCount(input.code)).toBe(0);
  });

  it('REQ-SCR-001 a valid source saves one draft with its compiled bundle; a second save replaces it', async () => {
    const input = draftInput();
    const first = await save(input);
    expect(first.errors).toEqual([]);
    expect(first.mapping?.draft).toMatchObject({ version: 1, status: 'DRAFT', source: SOURCE });
    const id = first.mapping?.id as string;
    const second = await save({ ...input, mappingId: id, source: `${SOURCE}\n// v2\n` });
    expect(second.mapping?.versions).toHaveLength(1);
    expect(second.mapping?.draft?.id).toBe(first.mapping?.draft?.id);
    const [row] = await rows(
      T.acme,
      sql`select compiled_js is not null as compiled, source_map is not null as mapped, sdk_version, source_hash from mapping_version where mapping_id = ${id}`,
    );
    expect(row).toMatchObject({ compiled: true, mapped: true });
    expect(row?.source_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('AC6 REQ-SCR-011 REQ-SCR-008 testMapping', () => {
  it('REQ-SCR-011 returns one result per case, a diff for a failing case and a ScriptError in the TypeScript source', async () => {
    const { id, caseIds } = await mappingWith(['pass', 'differs', 'throws']);
    const r = await gql(ctx.yoga, TEST, await as('developer'), { mappingId: id, draft: true });
    expect(r.body.errors).toBeUndefined();
    const report = r.body.data.testMapping;
    expect(report).toMatchObject({ passed: 1, failed: 2 });
    expect(report.cases).toHaveLength(3);
    const byName = Object.fromEntries(
      report.cases.map((c: { testCase: { name: string } }) => [c.testCase.name, c]),
    );
    expect(byName.pass).toMatchObject({
      passed: true,
      diff: null,
      error: null,
      testCase: { id: caseIds.pass },
    });
    expect(byName.pass.output).toMatchObject({ rec: 'acme_order_v1' });
    expect(byName.differs).toMatchObject({ passed: false, error: null });
    expect(byName.differs.diff).toMatch(/@@/);
    // Q-243: the line of the throw and the column of the Error it throws.
    expect(byName.throws).toMatchObject({
      passed: false,
      diff: null,
      error: { code: 'MAPPING_ERROR', file: 'mapping.ts', line: 7, column: 15 },
    });
  });

  it('REQ-SCR-011 testMapping of the current version and of a missing draft', async () => {
    const { id } = await mappingWith(['pass']);
    const none = await gql(ctx.yoga, TEST, await as('developer'), { mappingId: id, draft: false });
    expect(codes(none.body)).toEqual(['CONFLICT']);
    await gql(ctx.yoga, PUBLISH, await as('developer'), { mappingId: id });
    const current = await gql(ctx.yoga, TEST, await as('developer'), {
      mappingId: id,
      draft: false,
    });
    expect(current.body.data.testMapping).toMatchObject({ passed: 1, failed: 0 });
    const noDraft = await gql(ctx.yoga, TEST, await as('developer'), {
      mappingId: id,
      draft: true,
    });
    expect(codes(noDraft.body)).toEqual(['CONFLICT']);
  });
});

describe('AC7 REQ-SCR-010 REQ-SCR-011 publishMapping', () => {
  it('REQ-SCR-010 all cases passing creates version N+1, makes it current and leaves version N unchanged', async () => {
    const { id } = await mappingWith(['pass']);
    const v1 = await gql(ctx.yoga, PUBLISH, await as('developer'), {
      mappingId: id,
      notes: 'first',
    });
    expect(v1.body.data.publishMapping.errors).toEqual([]);
    const first = v1.body.data.publishMapping.mapping;
    expect(first.currentVersion).toMatchObject({ version: 1, status: 'PUBLISHED' });
    expect(first.draft).toBeNull();
    const [before] = await rows(
      T.acme,
      sql`select * from mapping_version where id = ${first.currentVersion.id}`,
    );

    const saved = await save({
      ...draftInput(),
      code: first.code,
      mappingId: id,
      source: `${SOURCE}\n// v2\n`,
    });
    expect(saved.mapping?.draft?.version).toBe(2);
    const v2 = await gql(ctx.yoga, PUBLISH, await as('developer'), { mappingId: id });
    const second = v2.body.data.publishMapping.mapping;
    expect(second.currentVersion).toMatchObject({ version: 2, status: 'PUBLISHED' });
    expect(second.versions.map((v: { version: number }) => v.version)).toEqual([1, 2]);
    const [after] = await rows(
      T.acme,
      sql`select * from mapping_version where id = ${first.currentVersion.id}`,
    );
    expect(after).toEqual(before);
  });

  it('REQ-SCR-011 a failing case without an override returns a user error and publishes nothing', async () => {
    const { id } = await mappingWith(['pass', 'differs']);
    const snap = await snapshotVersion(T.acme);
    const r = await gql(ctx.yoga, PUBLISH, await as('admin'), { mappingId: id });
    expect(r.body.data.publishMapping).toMatchObject({
      mapping: null,
      errors: [{ field: ['mappingId'], code: 'TESTS_FAILED' }],
    });
    const [m] = await rows(T.acme, sql`select current_version_id from mapping where id = ${id}`);
    expect(m?.current_version_id).toBeNull();
    expect(await snapshotVersion(T.acme)).toBe(snap);
  });
});

describe('AC8 REQ-SCR-011 admin override', () => {
  it('REQ-SCR-011 an admin publishes with failing cases and an override reason, recorded in the audit event', async () => {
    const { id, caseIds } = await mappingWith(['pass', 'differs']);
    const r = await gql(ctx.yoga, PUBLISH, await as('admin'), {
      mappingId: id,
      overrideReason: 'Partner sends a known variant until January',
    });
    expect(r.body.data.publishMapping.errors).toEqual([]);
    expect(r.body.data.publishMapping.mapping.currentVersion).toMatchObject({ version: 1 });
    const audit = await lastAudit(T.acme, 'publishMapping', id);
    expect(audit.actor_id).toBe(U.admin);
    expect(audit.after).toMatchObject({
      overrideReason: 'Partner sends a known variant until January',
      failedCaseIds: [caseIds.differs],
    });
  });

  it('REQ-SCR-011 a developer with an override reason gets a user error and nothing is published', async () => {
    const { id } = await mappingWith(['differs']);
    const r = await gql(ctx.yoga, PUBLISH, await as('developer'), {
      mappingId: id,
      overrideReason: 'trust me',
    });
    expect(r.body.data.publishMapping).toMatchObject({
      mapping: null,
      errors: [{ field: ['overrideReason'], code: 'FORBIDDEN' }],
    });
    expect(await auditCount(T.acme, 'publishMapping', id)).toBe(0);
  });
});

describe('AC10 REQ-ARC-006 snapshot publish of mappings', () => {
  it('REQ-ARC-006 publishMapping bumps the snapshot by one with the new version; drafts and cases do not', async () => {
    const { id } = await mappingWith(['pass']);
    let snap = await snapshotVersion(T.acme);
    await gql(ctx.yoga, PUBLISH, await as('developer'), { mappingId: id });
    expect(await snapshotVersion(T.acme)).toBe(snap + 1);
    // Snapshots carry the mappings rules use (REQ-SCR-010): add a rule on the latest version.
    await withTenant(ctx.owner.db, T.acme, (tx) =>
      tx.insert(translationRule).values({
        id: randomUUID(),
        tenantId: T.acme,
        fromEditype: 'edifact',
        fromMessageType: `ORDERS_${randomBytes(3).toString('hex')}`,
        toPartnerId: SEED_IDS.partners.acme.retailco,
        mappingId: id,
        active: true,
      }),
    );
    snap = await snapshotVersion(T.acme);
    const code = (await rows(T.acme, sql`select code from mapping where id = ${id}`))[0]?.code;
    await save({ ...draftInput(), code, mappingId: id, source: `${SOURCE}\n// v2\n` });
    await addCase(id, 'pass');
    expect(await snapshotVersion(T.acme)).toBe(snap);
    const r = await gql(ctx.yoga, PUBLISH, await as('developer'), { mappingId: id });
    const v2 = r.body.data.publishMapping.mapping.currentVersion.id;
    expect(await snapshotVersion(T.acme)).toBe(snap + 1);
    const config = await ctx.snapshots.current(T.acme);
    expect(config.mappingBundles.map((b) => b.mappingVersionId)).toContain(v2);
  });
});

describe('AC11 REQ-API-008 mapping mutations write one audit event each', () => {
  it('REQ-API-008 saveMappingDraft, upsertMappingTestCase and publishMapping, with the source in the after image', async () => {
    const saved = await save(draftInput());
    const id = saved.mapping?.id as string;
    expect(await auditCount(T.acme, 'saveMappingDraft', id)).toBe(1);
    const draftAudit = await lastAudit(T.acme, 'saveMappingDraft', id);
    expect(draftAudit.before).toBeNull();
    expect(draftAudit.after).toMatchObject({ version: { status: 'draft', source: SOURCE } });
    const caseId = await addCase(id, 'pass');
    expect(await auditCount(T.acme, 'upsertMappingTestCase', caseId)).toBe(1);
    const caseAudit = await lastAudit(T.acme, 'upsertMappingTestCase', caseId);
    expect(caseAudit.after).toMatchObject({ mappingId: id, name: 'pass' });
    expect(String(caseAudit.after.inputKey)).toMatch(
      new RegExp(`^t/${T.acme}/tests/${id}/${caseId}/input/`),
    );
    await gql(ctx.yoga, PUBLISH, await as('developer'), { mappingId: id });
    expect(await auditCount(T.acme, 'publishMapping', id)).toBe(1);
    const pub = await lastAudit(T.acme, 'publishMapping', id);
    expect(pub.before).toMatchObject({ currentVersionId: null, version: { status: 'draft' } });
    expect(pub.after).toMatchObject({ version: { status: 'published', source: SOURCE } });
  });
});

describe('AC12 REQ-SEC-001 cross-tenant mappings', () => {
  it("REQ-SEC-001 tenant A cannot read, test, publish or add cases to tenant B's mappings", async () => {
    const dev = await as('developer');
    const read = await gql(ctx.yoga, `query ($id: ID!) { mapping(id: $id) { id } }`, dev, {
      id: globexMapping,
    });
    expect(read.body.data.mapping).toBeNull();
    const list = await gql(ctx.yoga, `{ mappings { id } }`, dev);
    expect(list.body.data.mappings.map((m: { id: string }) => m.id)).not.toContain(globexMapping);
    const test = await gql(ctx.yoga, TEST, dev, { mappingId: globexMapping, draft: true });
    expect(codes(test.body)).toEqual(['NOT_FOUND']);
    const pub = await gql(ctx.yoga, PUBLISH, dev, { mappingId: globexMapping });
    expect(codes(pub.body)).toEqual(['NOT_FOUND']);
    const input = await stage(T.acme, 'mapping_test_input', benchFile('cases/pass/input.edi'));
    const add = await gql(ctx.yoga, CASE, dev, {
      input: { mappingId: globexMapping, name: 'x', inputUploadKey: input },
    });
    expect(codes(add.body)).toEqual(['NOT_FOUND']);
    const save2 = await save({ ...draftInput(), mappingId: globexMapping });
    expect(save2.errors).toEqual([
      expect.objectContaining({ field: ['input', 'mappingId'], code: 'NOT_FOUND' }),
    ]);
    const [count] = await rows(
      T.globex,
      sql`select count(*) as n from mapping_version where mapping_id = ${globexMapping}`,
    );
    expect(Number(count?.n)).toBe(0);
  });

  it("REQ-SEC-001 tenant A cannot use an upload key under tenant B's prefix", async () => {
    const { id } = await mappingWith([]);
    const foreign = await stage(T.globex, 'mapping_test_input', benchFile('cases/pass/input.edi'));
    const r = await gql(ctx.yoga, CASE, await as('developer'), {
      input: { mappingId: id, name: 'x', inputUploadKey: foreign },
    });
    expect(r.body.data.upsertMappingTestCase.errors).toEqual([
      expect.objectContaining({ field: ['input', 'inputUploadKey'], code: 'FIELD_INVALID' }),
    ]);
  });
});

describe('AC13 section 15 role matrix for mappings', () => {
  for (const role of ['operator', 'viewer'] as const) {
    it(`section 15 ${role}s get FORBIDDEN on every mapping mutation and testMapping`, async () => {
      const headers = await as(role);
      const calls = [
        { query: SAVE, variables: { input: draftInput() } },
        { query: CASE, variables: { input: { mappingId: globexMapping, name: 'x' } } },
        { query: TEST, variables: { mappingId: globexMapping, draft: true } },
        { query: PUBLISH, variables: { mappingId: globexMapping } },
      ];
      for (const c of calls) {
        const r = await gql(ctx.yoga, c.query, headers, c.variables);
        expect(codes(r.body), c.query).toEqual(['FORBIDDEN']);
      }
    });
  }

  it('section 15 viewers can read mappings with their versions and test cases', async () => {
    await mappingWith(['pass']);
    const r = await gql(
      ctx.yoga,
      `{ mappings { id versions { id } testCases { id name } } }`,
      await as('viewer'),
    );
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.mappings.length).toBeGreaterThan(0);
  });
});

describe('WP-503 test case files and fixtures', () => {
  it('Q-016 a new case needs an input file and a valid context fixture', async () => {
    const { id } = await mappingWith([]);
    const noInput = await gql(ctx.yoga, CASE, await as('developer'), {
      input: { mappingId: id, name: 'x' },
    });
    expect(noInput.body.data.upsertMappingTestCase.errors).toEqual([
      expect.objectContaining({ field: ['input', 'inputUploadKey'] }),
    ]);
    const input = await stage(T.acme, 'mapping_test_input', benchFile('cases/pass/input.edi'));
    const bad = await gql(ctx.yoga, CASE, await as('developer'), {
      input: { mappingId: id, name: 'x', inputUploadKey: input, ctxFixture: { unknown: 1 } },
    });
    expect(bad.body.data.upsertMappingTestCase.errors[0].field.slice(0, 2)).toEqual([
      'input',
      'ctxFixture',
    ]);
  });

  it('Q-073 a case file moves to its final key and downloads through a presigned URL', async () => {
    const { id, caseIds } = await mappingWith(['pass']);
    const [row] = await rows(
      T.acme,
      sql`select input_blob_key, expected_blob_key from mapping_test_case where id = ${caseIds.pass}`,
    );
    expect(row?.input_blob_key).toMatch(
      new RegExp(`^t/${T.acme}/tests/${id}/${caseIds.pass}/input/`),
    );
    expect(row?.expected_blob_key).toMatch(
      new RegExp(`^t/${T.acme}/tests/${id}/${caseIds.pass}/expected/`),
    );
    const r = await gql(
      ctx.yoga,
      `query ($id: ID!) { mapping(id: $id) { testCases { inputDownloadUrl expectedDownloadUrl } } }`,
      await as('developer'),
      { id },
    );
    expect(r.body.data.mapping.testCases[0].inputDownloadUrl).toEqual(expect.any(String));
    // Renaming the case keeps its files.
    const renamed = await gql(ctx.yoga, CASE, await as('developer'), {
      input: { id: caseIds.pass, mappingId: id, name: 'renamed' },
    });
    expect(renamed.body.data.upsertMappingTestCase).toMatchObject({
      errors: [],
      testCase: { name: 'renamed' },
    });
    const [after] = await rows(
      T.acme,
      sql`select input_blob_key from mapping_test_case where id = ${caseIds.pass}`,
    );
    expect(after?.input_blob_key).toBe(row?.input_blob_key);
  });
});
