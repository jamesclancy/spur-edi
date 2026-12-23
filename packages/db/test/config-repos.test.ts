import { describe, expect, it } from 'vitest';
import { createCodeListsRepository } from '../src/repositories/code-lists.ts';
import { createGrammarsRepository, likePattern } from '../src/repositories/grammars.ts';
import { createMappingsRepository } from '../src/repositories/mappings.ts';
import { withTenant } from '../src/tenant.ts';
import { fakeDb } from './fake-db.ts';

const T = '01940000-0000-7000-8000-000000000001';
const G = '01940000-0000-7000-8000-000000005001';
const L = '01940000-0000-7000-8000-000000006001';
const AT = new Date('2026-12-23T09:00:00.000Z');
const grammarRow = [G, T, 'json', 'order', 1, 'draft', null, { grammar: 1 }, 'c'];

describe('WP-503 grammars repository', () => {
  it('REQ-GRM-001 list filters by editype and escapes the search term', async () => {
    const { db, sqlOf, statements } = fakeDb([[grammarRow]]);
    const repo = createGrammarsRepository();
    const rows = await withTenant(db, T, (tx) => repo.list(tx, { editype: 'json', search: '5%_' }));
    expect(rows).toEqual([expect.objectContaining({ id: G, messageType: 'order', version: 1 })]);
    expect(sqlOf()[0]).toMatch(
      /"grammar"."editype" = \$1 and \("grammar"."message_type" ilike \$2/,
    );
    expect(statements.at(-2)?.params).toEqual(['json', '%5\\%\\_%', '%5\\%\\_%']);
    expect(likePattern('a\\b')).toBe('%a\\\\b%');
  });

  it('REQ-GRM-001 getMany skips ids that are not UUIDs; maxVersion and draftOf', async () => {
    const { db, sqlOf } = fakeDb([[grammarRow], [[3]], [grammarRow], []]);
    const repo = createGrammarsRepository();
    await withTenant(db, T, async (tx) => {
      expect(await repo.getMany(tx, ['x'])).toEqual([]);
      expect(await repo.getMany(tx, [G, 'x'])).toHaveLength(1);
      expect(await repo.maxVersion(tx, 'json', 'order')).toBe(3);
      expect(await repo.draftOf(tx, 'json', 'order')).toMatchObject({ id: G });
      expect(await repo.draftOf(tx, 'json', 'other')).toBeNull();
    });
    expect(sqlOf()[1]).toMatch(/select max\("version"\) from "grammar"/);
    expect(sqlOf()[2]).toMatch(/"grammar"."tenant_id" is not null .* "grammar"."status" = \$3/);
  });

  it('AC3 updateDraft and publish touch only tenant drafts and report whether they did', async () => {
    const { db, sqlOf } = fakeDb([[], [[G]], [], [[G]], []]);
    const repo = createGrammarsRepository();
    await withTenant(db, T, async (tx) => {
      await repo.insert(tx, {
        id: G,
        tenantId: T,
        editype: 'json',
        messageType: 'order',
        version: 1,
        status: 'draft',
        body: { grammar: 1 },
        checksum: 'c',
      });
      expect(
        await repo.updateDraft(tx, G, {
          version: 2,
          extendsId: null,
          body: { a: 1 },
          checksum: 'd',
        }),
      ).toBe(true);
      expect(
        await repo.updateDraft(tx, G, {
          version: 2,
          extendsId: null,
          body: { a: 1 },
          checksum: 'd',
        }),
      ).toBe(false);
      expect(await repo.publish(tx, G)).toBe(true);
      expect(await repo.publish(tx, G)).toBe(false);
    });
    expect(sqlOf()[0]).toMatch(/^insert into "grammar"/);
    for (const s of sqlOf().slice(1)) {
      expect(s).toMatch(/"grammar"."tenant_id" is not null and "grammar"."status" = /);
    }
  });
});

describe('WP-503 code lists repository', () => {
  const listRow = [L, T, 'UOM', 'Units', ['x12'], AT];

  it('REQ-CL-001 list, getMany, codeTaken and entries with a search', async () => {
    const L2 = '01940000-0000-7000-8000-000000000a02';
    const { db, sqlOf } = fakeDb([
      [listRow],
      [listRow],
      [[L]],
      [],
      [[L, 'KG', { x12: 'KG' }]],
      [
        [L, 'KG', { x12: 'KG' }],
        [L2, 'EA', { x12: 'EA' }],
      ],
    ]);
    const repo = createCodeListsRepository();
    await withTenant(db, T, async (tx) => {
      expect(await repo.list(tx)).toEqual([expect.objectContaining({ id: L, code: 'UOM' })]);
      expect(await repo.getMany(tx, ['nope'])).toEqual([]);
      expect(await repo.getMany(tx, [L])).toHaveLength(1);
      expect(await repo.codeTaken(tx, 'UOM', null)).toBe(true);
      expect(await repo.codeTaken(tx, 'UOM', L)).toBe(false);
      expect(await repo.entries(tx, L, 'kg')).toEqual([{ key: 'KG', values: { x12: 'KG' } }]);
      // REQ-API-007: the entries of several lists come from one query.
      expect(await repo.entriesOfLists(tx, [L, L2, 'nope'])).toEqual([
        { listId: L, key: 'KG', values: { x12: 'KG' } },
        { listId: L2, key: 'EA', values: { x12: 'EA' } },
      ]);
      expect(await repo.entriesOfLists(tx, ['nope'])).toEqual([]);
    });
    expect(sqlOf()[3]).toMatch(/"code_list"."id" <> \$2/);
    expect(sqlOf()[4]).toMatch(/"code_list_entry"."values"::text ilike/);
    expect(sqlOf()[5]).toMatch(/"code_list_entry"."list_id" in \(\$1, \$2\)/);
    expect(sqlOf()).toHaveLength(6);
  });

  it('REQ-CL-001 insert, update, touch, replace and merge entries in chunks', async () => {
    const { db, sqlOf } = fakeDb(() => []);
    const repo = createCodeListsRepository();
    const entries = Array.from({ length: 1001 }, (_, i) => ({
      key: `K${i}`,
      values: { v: `${i}` },
    }));
    await withTenant(db, T, async (tx) => {
      await repo.insert(tx, {
        id: L,
        tenantId: T,
        code: 'UOM',
        name: 'U',
        columns: ['v'],
        updatedAt: AT,
      });
      await repo.update(tx, L, { code: 'UOM', name: 'V', columns: ['v'], updatedAt: AT });
      await repo.touch(tx, L, AT);
      await repo.replaceEntries(tx, T, L, entries);
      await repo.mergeEntries(tx, T, L, entries.slice(0, 2));
    });
    const s = sqlOf();
    expect(s[0]).toMatch(/^insert into "code_list"/);
    expect(s[1]).toMatch(/^update "code_list" set "code" = \$1/);
    expect(s[2]).toMatch(/^update "code_list" set "updated_at"/);
    expect(s[3]).toMatch(/^delete from "code_list_entry"/);
    expect(s.filter((x) => x.startsWith('insert into "code_list_entry"'))).toHaveLength(3);
    expect(s.at(-1)).toMatch(
      /on conflict \("list_id","key"\) do update set "values" = excluded.values/,
    );
  });
});

describe('WP-503 mappings repository', () => {
  const M = '01940000-0000-7000-8000-000000007001';
  const V = '01940000-0000-7000-8000-000000007002';
  const mappingRow = [M, T, 'ORD', 'Orders', 'edifact', 'ORDERS', 'json', 'order', null];

  it('REQ-SCR-010 reads skip non-UUID ids; listings never select the compiled script', async () => {
    const { db, sqlOf } = fakeDb(() => []);
    const repo = createMappingsRepository();
    await withTenant(db, T, async (tx) => {
      expect(await repo.getMany(tx, ['x'])).toEqual([]);
      expect(await repo.versionsOf(tx, ['x'])).toEqual([]);
      expect(await repo.versionsById(tx, ['x'])).toEqual([]);
      expect(await repo.testCasesOf(tx, ['x'])).toEqual([]);
      expect(await repo.version(tx, 'x')).toBeNull();
      await repo.list(tx, 'ord');
      await repo.versionsOf(tx, [M]);
      await repo.versionsById(tx, [V]);
      await repo.testCasesOf(tx, [M]);
      expect(await repo.codeTaken(tx, 'ORD', M)).toBe(false);
    });
    const s = sqlOf();
    expect(s[0]).toMatch(/"mapping"."code" ilike \$1 or "mapping"."name" ilike \$2/);
    for (const q of s.slice(1, 3)) {
      expect(q).not.toMatch(/"compiled_js"(?! is not null)|source_map/);
      expect(q).toMatch(/"compiled_js" is not null/);
    }
    expect(s[4]).toMatch(/"mapping"."id" <> \$2/);
  });

  it('REQ-SCR-010 writes: drafts only are updated or published', async () => {
    const { db, sqlOf } = fakeDb([[mappingRow], [], [], [], [], [[V]], [], [[V]], [], []]);
    const repo = createMappingsRepository();
    const at = new Date('2026-12-23T00:00:00Z');
    await withTenant(db, T, async (tx) => {
      expect(await repo.getMany(tx, [M])).toHaveLength(1);
      const fields = {
        code: 'ORD',
        name: 'Orders',
        fromEditype: 'edifact',
        fromMessageType: 'ORDERS',
        toEditype: 'json',
        toMessageType: 'order',
      };
      await repo.insert(tx, { id: M, tenantId: T, currentVersionId: null, ...fields });
      await repo.update(tx, M, fields);
      await repo.setCurrentVersion(tx, M, V);
      const write = {
        source: 's',
        compiledJs: 'c',
        sourceMap: 'm',
        sdkVersion: '1',
        sourceHash: 'h',
        createdBy: M,
        createdAt: at,
      };
      await repo.insertVersion(tx, {
        id: V,
        tenantId: T,
        mappingId: M,
        version: 1,
        status: 'draft',
        notes: null,
        ...write,
      });
      expect(await repo.updateDraft(tx, V, write)).toBe(true);
      expect(await repo.updateDraft(tx, V, write)).toBe(false);
      expect(await repo.publishVersion(tx, V, 'n', 'h')).toBe(true);
      const testCase = {
        name: 'c',
        inputBlobKey: 'i',
        expectedBlobKey: '',
        ctxFixture: {},
      };
      await repo.insertTestCase(tx, { id: V, tenantId: T, mappingId: M, ...testCase });
      await repo.updateTestCase(tx, V, testCase);
    });
    const s = sqlOf();
    expect(s.filter((q) => q.startsWith('update "mapping_version"'))).toHaveLength(3);
    for (const q of s.filter((x) => x.startsWith('update "mapping_version"'))) {
      expect(q).toMatch(/"mapping_version"."status" = /);
    }
    // Q-250: only the tested source is published.
    expect(s.find((q) => q.includes('"notes" ='))).toMatch(/"mapping_version"."source_hash" = /);
  });

  it('REQ-SCR-010 lock selects the mapping row for update', async () => {
    const { db, sqlOf } = fakeDb([[mappingRow], []]);
    const repo = createMappingsRepository();
    await withTenant(db, T, async (tx) => {
      expect(await repo.lock(tx, 'x')).toBeNull();
      expect(await repo.lock(tx, M)).toMatchObject({ id: M, code: 'ORD' });
      expect(await repo.lock(tx, M)).toBeNull();
    });
    expect(sqlOf()[0]).toMatch(/from "mapping" where "mapping"."id" = \$1 for update$/);
  });
});
