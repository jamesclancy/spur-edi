import { readFileSync } from 'node:fs';
import { MemoryBlobStore } from '@spur/adapters-local';
import type {
  Database,
  GrammarRow,
  GrammarsRepository,
  MappingRow,
  MappingsRepository,
  MappingTestCaseRow,
  MappingVersionRow,
} from '@spur/db';
import { SpurError } from '@spur/domain';
import { parseGrammar } from '@spur/grammar';
import type { AuditEntry, MappingRec } from '@spur/graphql';
import { createQuickJsRuntime } from '@spur/script-runtime';
import { describe, expect, it } from 'vitest';
import type { ConfigPublisher } from '../src/sources/config-shared.ts';
import {
  databaseMappingsSource,
  databaseMappingTestsSource,
  testFileKey,
} from '../src/sources/mappings.ts';
import { clock, T, U } from './fakes.ts';

// Unit tests of the WP-503 mapping sources over in-memory repositories, the memory blob store and
// the real compiler, test bench and QuickJS runtime; mappings.int.test.ts runs them on Postgres.

const TX: Record<string, unknown> = { execute: async () => ({ rows: [] }) };
TX.transaction = async (fn: (tx: unknown) => unknown) => fn(TX);
const db = { transaction: async (fn: (tx: unknown) => unknown) => fn(TX) } as unknown as Database;

const root = new URL('../../../packages/', import.meta.url);
const file = (path: string) => readFileSync(new URL(path, root));
const bench = (path: string) => file(`test-fixtures/mappings/orders-bench/${path}`);
const SOURCE = bench('mapping.ts').toString('utf8');
const pack = (path: string, format: 'yaml' | 'json', id: string): GrammarRow => {
  const doc = parseGrammar(file(`grammar-packs/samples/${path}`).toString('utf8'), format);
  return {
    id,
    tenantId: null,
    editype: doc.editype,
    messageType: doc.messageType,
    version: doc.version,
    status: 'published',
    extendsId: null,
    body: doc as unknown as Record<string, unknown>,
    checksum: 'c',
  };
};
const PACKS = [
  pack('edifact/ORDERS_D96A.sample.yaml', 'yaml', '01940000-0000-7000-8000-00000000b001'),
  pack('json/acme_order_v1.sample.json', 'json', '01940000-0000-7000-8000-00000000b002'),
];

function store() {
  const maps: MappingRow[] = [];
  const versions: MappingVersionRow[] = [];
  const cases: MappingTestCaseRow[] = [];
  const strip = ({ compiledJs: _c, sourceMap: _s, ...v }: MappingVersionRow) => v;
  const repo: MappingsRepository = {
    list: async (_tx, search) => maps.filter((m) => !search || m.code.includes(search)),
    getMany: async (_tx, ids) => maps.filter((m) => ids.includes(m.id)),
    codeTaken: async (_tx, code, except) => maps.some((m) => m.code === code && m.id !== except),
    insert: async (_tx, row) => {
      maps.push({ ...row });
    },
    update: async (_tx, id, values) => {
      Object.assign(maps.find((m) => m.id === id) as MappingRow, values);
    },
    setCurrentVersion: async (_tx, id, versionId) => {
      (maps.find((m) => m.id === id) as MappingRow).currentVersionId = versionId;
    },
    versionsOf: async (_tx, ids) => versions.filter((v) => ids.includes(v.mappingId)).map(strip),
    versionsById: async (_tx, ids) => versions.filter((v) => ids.includes(v.id)).map(strip),
    version: async (_tx, id) => versions.find((v) => v.id === id) ?? null,
    insertVersion: async (_tx, row) => {
      versions.push({ ...row });
    },
    updateDraft: async (_tx, id, write) => {
      const v = versions.find((x) => x.id === id && x.status === 'draft');
      if (v !== undefined) Object.assign(v, write);
      return v !== undefined;
    },
    publishVersion: async (_tx, id, notes) => {
      const v = versions.find((x) => x.id === id && x.status === 'draft');
      if (v !== undefined) Object.assign(v, { status: 'published', notes });
      return v !== undefined;
    },
    testCasesOf: async (_tx, ids) => cases.filter((c) => ids.includes(c.mappingId)),
    insertTestCase: async (_tx, row) => {
      cases.push({ ...row });
    },
    updateTestCase: async (_tx, id, values) => {
      Object.assign(cases.find((c) => c.id === id) as MappingTestCaseRow, values);
    },
  };
  return { maps, versions, cases, repo };
}

const grammars = (rows: GrammarRow[]): GrammarsRepository =>
  ({ list: async () => rows }) as unknown as GrammarsRepository;

function setup(options: { compileError?: unknown; grammarRows?: GrammarRow[] } = {}) {
  const s = store();
  const blobs = new MemoryBlobStore({ clock });
  const calls = { compile: 0, publish: 0 };
  const publisher: ConfigPublisher = {
    compile: async () => {
      calls.compile += 1;
      if (options.compileError !== undefined) throw options.compileError;
    },
    publish: async () => {
      calls.publish += 1;
    },
  };
  const deps = {
    db,
    mappings: s.repo,
    grammars: grammars(options.grammarRows ?? PACKS),
    blobs,
    clock,
    publisher,
    runtime: createQuickJsRuntime(),
  };
  const audits: AuditEntry[] = [];
  const record = async (entry: AuditEntry) => {
    audits.push(entry);
  };
  const stage = async (name: string, bytes: Uint8Array) => {
    const key = `t/${T.acme}/uploads/mapping_test_input/${name}`;
    await blobs.put(key, bytes, { tenantId: T.acme, artifactId: name, contentType: 'x' });
    return key;
  };
  return {
    ...s,
    blobs,
    calls,
    audits,
    record,
    stage,
    source: databaseMappingsSource(deps, { tenantId: T.acme, userId: U.ada }),
    tests: databaseMappingTestsSource(deps, T.acme),
  };
}

const draft = (extra: Record<string, unknown> = {}) => ({
  code: 'ORD',
  name: 'Orders',
  fromEditype: 'edifact' as const,
  fromMessageType: 'ORDERS_D96A',
  toEditype: 'json' as const,
  toMessageType: 'acme_order_v1',
  source: SOURCE,
  ...extra,
});
const ok = <T>(r: { ok: T } | { errors: unknown } | null): T => {
  if (r === null || !('ok' in r)) throw new Error(JSON.stringify(r));
  return r.ok;
};

describe('WP-503 mappings source', () => {
  it('REQ-SCR-001 saveDraft compiles, stores one draft, replaces it and audits each save', async () => {
    const { source, record, audits, versions, calls } = setup();
    const first = ok(await source.saveDraft(draft(), record));
    expect(first.versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ status: 'draft', version: 1, createdBy: U.ada });
    expect(versions[0]?.compiledJs).toEqual(expect.any(String));
    const second = ok(
      await source.saveDraft(draft({ mappingId: first.id, source: `${SOURCE}\n// 2` }), record),
    );
    expect(second.draftVersionId).toBe(first.draftVersionId);
    expect(audits.map((a) => a.action)).toEqual(['saveMappingDraft', 'saveMappingDraft']);
    expect(calls).toEqual({ compile: 0, publish: 0 });
    expect(await source.list(null)).toHaveLength(1);
    expect(await source.getMappings([first.id, 'x'])).toEqual([expect.any(Object), null]);
    expect(await source.getMappingVersions([first.draftVersionId as string])).toEqual([
      expect.objectContaining({ version: 1 }),
    ]);
  });

  it('REQ-SCR-001 compile errors, an unknown mapping and a taken code store nothing', async () => {
    const { source, record, maps } = setup();
    expect(await source.saveDraft(draft({ source: 'export default {' }), record)).toMatchObject({
      errors: [{ field: ['input', 'source', expect.any(String), expect.any(String)] }],
    });
    expect(await source.saveDraft(draft({ mappingId: 'nope' }), record)).toMatchObject({
      errors: [{ code: 'NOT_FOUND' }],
    });
    ok(await source.saveDraft(draft(), record));
    expect(await source.saveDraft(draft(), record)).toMatchObject({
      errors: [{ field: ['input', 'code'], code: 'CONFLICT' }],
    });
    expect(maps).toHaveLength(1);
  });

  it('Q-073 upsertTestCase copies staged files to final keys and checks the fixture', async () => {
    const { source, record, stage, blobs, cases } = setup();
    const m = ok(await source.saveDraft(draft(), record));
    expect(await source.upsertTestCase({ mappingId: 'nope', name: 'x' }, record)).toBeNull();
    expect(await source.upsertTestCase({ mappingId: m.id, name: 'x' }, record)).toMatchObject({
      errors: [{ field: ['input', 'inputUploadKey'] }],
    });
    expect(
      await source.upsertTestCase({ id: 'nope', mappingId: m.id, name: 'x' }, record),
    ).toMatchObject({ errors: [{ code: 'NOT_FOUND' }] });
    const key = await stage('u1', bench('cases/pass/input.edi'));
    expect(
      await source.upsertTestCase(
        { mappingId: m.id, name: 'x', inputKey: key, ctxFixture: { nope: 1 } },
        record,
      ),
    ).toMatchObject({ errors: [{ field: ['input', 'ctxFixture'] }] });
    expect(
      await source.upsertTestCase({ mappingId: m.id, name: 'x', inputKey: `${key}-gone` }, record),
    ).toMatchObject({ errors: [{ code: 'NOT_FOUND' }] });
    const big = await stage('big', new Uint8Array(10 * 1024 * 1024 + 1));
    expect(
      await source.upsertTestCase({ mappingId: m.id, name: 'x', inputKey: big }, record),
    ).toMatchObject({ errors: [{ message: expect.stringContaining('larger') }] });
    const saved = ok(
      await source.upsertTestCase({ mappingId: m.id, name: 'x', inputKey: key }, record),
    );
    expect(saved.inputKey).toBe(testFileKey(T.acme, m.id, saved.id, 'input', key));
    expect(saved.expectedKey).toBeUndefined();
    expect(await blobs.get(saved.inputKey as string)).toBeDefined();
    // The same upload again (write-once key exists) and a rename keep the file.
    const again = ok(
      await source.upsertTestCase(
        { id: saved.id, mappingId: m.id, name: 'y', inputKey: key },
        record,
      ),
    );
    expect(again).toMatchObject({ name: 'y', inputKey: saved.inputKey });
    expect(cases).toHaveLength(1);
  });

  it('REQ-SCR-010 publish checks the tested draft, compiles, records an override and publishes', async () => {
    const { source, record, audits, calls } = setup();
    const m = ok(await source.saveDraft(draft(), record));
    const d = m.versions[0] as MappingRec['versions'][number];
    const base = { draftVersionId: d.id, sourceHash: d.sourceHash, notes: 'n', override: null };
    expect(await source.publish('nope', base, record)).toBeNull();
    expect(await source.publish(m.id, { ...base, sourceHash: 'stale' }, record)).toMatchObject({
      errors: [{ code: 'CONFLICT' }],
    });
    const published = ok(
      await source.publish(
        m.id,
        { ...base, override: { reason: 'known', failedCaseIds: ['c1'] } },
        record,
      ),
    );
    expect(published).toMatchObject({ currentVersionId: d.id, draftVersionId: null });
    expect(audits.at(-1)?.after).toMatchObject({ overrideReason: 'known', failedCaseIds: ['c1'] });
    expect(calls).toEqual({ compile: 1, publish: 1 });
  });

  it('REQ-ARC-006 a publish that would not compile is refused and not published', async () => {
    const { source, record, calls } = setup({ compileError: new SpurError('CONFIG_INVALID', 'x') });
    const m = ok(await source.saveDraft(draft(), record));
    const d = m.versions[0] as MappingRec['versions'][number];
    expect(
      await source.publish(
        m.id,
        { draftVersionId: d.id, sourceHash: d.sourceHash, notes: null, override: null },
        record,
      ),
    ).toMatchObject({ errors: [{ field: ['mappingId'], code: 'CONFIG_INVALID' }] });
    expect(calls.publish).toBe(0);
  });
});

describe('WP-503 mapping test bench source', () => {
  it('REQ-SCR-011 runs every case on one session and maps results and warnings', async () => {
    const { source, tests, record, stage } = setup();
    const m = ok(await source.saveDraft(draft(), record));
    for (const name of ['pass', 'throws'] as const) {
      const input = await stage(`${name}-in`, bench(`cases/${name}/input.edi`));
      const expected =
        name === 'pass'
          ? await stage(`${name}-ex`, bench(`cases/${name}/expected.json`))
          : undefined;
      ok(
        await source.upsertTestCase(
          {
            mappingId: m.id,
            name,
            inputKey: input,
            ...(expected ? { expectedKey: expected } : {}),
            ctxFixture: { partners: { from: { code: 'ACME' } } },
          },
          record,
        ),
      );
    }
    const mapping = (await source.getMappings([m.id]))[0] as MappingRec;
    const run = await tests.run(mapping, true);
    expect(run.cases.map((c) => [c.testCase.name, c.passed])).toEqual([
      ['pass', true],
      ['throws', false],
    ]);
    expect(run.cases[1]?.error).toMatchObject({ file: 'mapping.ts', line: 7 });
    expect(Array.isArray(run.warnings)).toBe(true);
    await expect(tests.run(mapping, false)).rejects.toMatchObject({
      extensions: { code: 'CONFLICT' },
    });
    expect(await tests.fileUrl(mapping.testCases[0]?.inputKey as string, 60)).toEqual(
      expect.any(String),
    );
  });

  it('REQ-SCR-011 a missing grammar fails every case; a missing version is a CONFLICT', async () => {
    const { source, tests, record, stage } = setup({ grammarRows: [] });
    const m = ok(await source.saveDraft(draft(), record));
    const input = await stage('in', bench('cases/pass/input.edi'));
    ok(await source.upsertTestCase({ mappingId: m.id, name: 'a', inputKey: input }, record));
    const mapping = (await source.getMappings([m.id]))[0] as MappingRec;
    const run = await tests.run(mapping, true);
    expect(run.cases[0]).toMatchObject({ passed: false, error: { code: 'GRAMMAR_INVALID' } });
    await expect(
      tests.run({ ...mapping, draftVersionId: '01940000-0000-7000-8000-00000000ffff' }, true),
    ).rejects.toMatchObject({ extensions: { code: 'CONFLICT' } });
  });
});
