import { readFileSync } from 'node:fs';
import { MemoryBlobStore } from '@spur/adapters-local';
import type {
  CodeListEntryRow,
  CodeListRow,
  CodeListsRepository,
  Database,
  GrammarRow,
  GrammarsRepository,
} from '@spur/db';
import { SpurError } from '@spur/domain';
import { parseGrammar } from '@spur/grammar';
import type { AuditEntry } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { databaseCodeListsSource } from '../src/sources/code-lists.ts';
import { type ConfigPublisher, isUniqueViolation, readBlob } from '../src/sources/config-shared.ts';
import { databaseGrammarsSource, storedBody } from '../src/sources/grammars.ts';
import { clock, T } from './fakes.ts';

// Unit tests of the WP-503 grammar and code list sources over in-memory repositories, the memory
// blob store and a stand-in publisher; grammars-code-lists.int.test.ts runs them on Postgres.

const TX: Record<string, unknown> = { execute: async () => ({ rows: [] }) };
TX.transaction = async (fn: (tx: unknown) => unknown) => fn(TX);
const db = { transaction: async (fn: (tx: unknown) => unknown) => fn(TX) } as unknown as Database;

const SHARED = '01940000-0000-7000-8000-00000000a001';
const OTHER_EDITYPE = '01940000-0000-7000-8000-00000000a002';
const jsonPack = parseGrammar(
  readFileSync(
    new URL(
      '../../../packages/grammar-packs/samples/json/acme_order_v1.sample.json',
      import.meta.url,
    ),
    'utf8',
  ),
  'json',
) as unknown as Record<string, unknown>;

function grammarsRepo(rows: GrammarRow[], fail: { insert?: unknown } = {}): GrammarsRepository {
  return {
    list: async (_tx, f) =>
      rows.filter(
        (r) =>
          (f.editype === undefined || r.editype === f.editype) &&
          (f.search === undefined || r.messageType.includes(f.search)),
      ),
    getMany: async (_tx, ids) => rows.filter((r) => ids.includes(r.id)),
    maxVersion: async (_tx, e, m) =>
      Math.max(
        0,
        ...rows.filter((r) => r.editype === e && r.messageType === m).map((r) => r.version),
      ),
    draftOf: async (_tx, e, m) =>
      rows.find(
        (r) =>
          r.tenantId !== null && r.editype === e && r.messageType === m && r.status === 'draft',
      ) ?? null,
    insert: async (_tx, row) => {
      if (fail.insert !== undefined) throw fail.insert;
      rows.push({ extendsId: null, tenantId: null, ...row });
    },
    updateDraft: async (_tx, id, write) => {
      const row = rows.find((r) => r.id === id);
      if (row === undefined) return false;
      Object.assign(row, write);
      return true;
    },
    publish: async (_tx, id) => {
      const row = rows.find((r) => r.id === id);
      if (row === undefined) return false;
      row.status = 'published';
      return true;
    },
  };
}

function publisher(compileError: unknown = null) {
  const calls = { compile: 0, publish: 0 };
  const p: ConfigPublisher = {
    compile: async () => {
      calls.compile += 1;
      if (compileError !== null) throw compileError;
    },
    publish: async () => {
      calls.publish += 1;
    },
  };
  return { p, calls };
}

function grammarsSetup(options: { compileError?: unknown; insertError?: unknown } = {}) {
  const rows: GrammarRow[] = [
    {
      id: SHARED,
      tenantId: null,
      editype: 'json',
      messageType: 'acme_order_v1',
      version: 1,
      status: 'published',
      extendsId: null,
      body: jsonPack,
      checksum: 'c',
    },
    {
      ...{ id: OTHER_EDITYPE, tenantId: null, editype: 'csv', messageType: 'x', version: 1 },
      status: 'published',
      extendsId: null,
      body: {},
      checksum: 'c',
    },
  ];
  const blobs = new MemoryBlobStore({ clock });
  const { p, calls } = publisher(options.compileError ?? null);
  const audits: AuditEntry[] = [];
  const record = async (entry: AuditEntry) => {
    audits.push(entry);
  };
  const source = databaseGrammarsSource(
    {
      db,
      grammars: grammarsRepo(rows, { insert: options.insertError }),
      blobs,
      clock,
      publisher: p,
      codeLists: async () => [],
    },
    T.acme,
  );
  return { rows, blobs, calls, audits, record, source };
}

const overlay = { grammar: 1, title: 'Overlay' };

describe('WP-503 grammars source', () => {
  it('REQ-GRM-001 storedBody writes the row identity and the base ref', () => {
    expect(
      storedBody(
        { editype: 'x12', extends: 'json/other@9', title: 't' },
        { editype: 'json', messageType: 'm', version: 2 },
        { editype: 'json', messageType: 'b', version: 1 },
      ),
    ).toEqual({ editype: 'json', messageType: 'm', version: 2, extends: 'json/b@1', title: 't' });
  });

  it('REQ-GRM-002 saves an overlay draft, rewrites it by id and audits both', async () => {
    const { source, record, audits, calls } = grammarsSetup();
    const saved = await source.saveDraft(
      { editype: 'json', messageType: 'mine', extendsId: SHARED, body: overlay },
      record,
    );
    if (!('ok' in saved)) throw new Error(JSON.stringify(saved));
    expect(saved.ok).toMatchObject({
      version: 1,
      status: 'draft',
      shared: false,
      title: 'Overlay',
    });
    const again = await source.saveDraft(
      {
        id: saved.ok.id,
        editype: 'json',
        messageType: 'mine',
        extendsId: SHARED,
        body: { ...overlay, title: 'B' },
      },
      record,
    );
    expect(again).toMatchObject({ ok: { id: saved.ok.id, title: 'B' } });
    expect(audits.map((a) => [a.action, a.before === null])).toEqual([
      ['saveGrammarDraft', true],
      ['saveGrammarDraft', false],
    ]);
    expect(calls).toEqual({ compile: 0, publish: 0 });
    expect(await source.list({ editype: 'json' })).toHaveLength(2);
    expect(await source.getGrammars([saved.ok.id, 'missing'])).toEqual([expect.any(Object), null]);
  });

  it('REQ-GRM-001 refuses unknown ids, a second draft, identity changes and bad bases', async () => {
    const { source, record } = grammarsSetup();
    const save = (input: Parameters<typeof source.saveDraft>[0]) => source.saveDraft(input, record);
    expect(
      await save({ id: 'nope', editype: 'json', messageType: 'm', body: overlay }),
    ).toMatchObject({
      errors: [{ field: ['input', 'id'], code: 'NOT_FOUND' }],
    });
    expect(
      await save({ id: SHARED, editype: 'json', messageType: 'acme_order_v1', body: overlay }),
    ).toMatchObject({
      errors: [{ code: 'CONFLICT' }],
    });
    const first = await save({
      editype: 'json',
      messageType: 'm',
      extendsId: SHARED,
      body: overlay,
    });
    if (!('ok' in first)) throw new Error('not saved');
    expect(
      await save({ editype: 'json', messageType: 'm', extendsId: SHARED, body: overlay }),
    ).toMatchObject({
      errors: [{ field: ['input', 'id'], code: 'CONFLICT' }],
    });
    expect(
      await save({
        id: first.ok.id,
        editype: 'json',
        messageType: 'n',
        extendsId: SHARED,
        body: overlay,
      }),
    ).toMatchObject({
      errors: [{ field: ['input', 'messageType'] }],
    });
    expect(
      await save({ editype: 'json', messageType: 'o', extendsId: 'nope', body: overlay }),
    ).toMatchObject({
      errors: [{ field: ['input', 'extendsId'], code: 'NOT_FOUND' }],
    });
    expect(
      await save({ editype: 'json', messageType: 'o', extendsId: OTHER_EDITYPE, body: overlay }),
    ).toMatchObject({
      errors: [{ field: ['input', 'extendsId'], code: 'CONFIG_INVALID' }],
    });
    expect(
      await save({
        id: first.ok.id,
        editype: 'json',
        messageType: 'm',
        extendsId: first.ok.id,
        body: overlay,
      }),
    ).toMatchObject({
      errors: [{ message: 'A grammar cannot extend itself' }],
    });
    // A base that does not resolve (records missing) fails the overlay check.
    expect(
      await save({ editype: 'csv', messageType: 'p', extendsId: OTHER_EDITYPE, body: overlay }),
    ).toMatchObject({
      errors: [{ field: ['input', 'extendsId'], code: 'GRAMMAR_INVALID' }],
    });
  });

  it('REQ-GRM-001 body errors point into input.body; a concurrent draft is a CONFLICT', async () => {
    const { source, record } = grammarsSetup();
    const bad = await source.saveDraft(
      { editype: 'json', messageType: 'q', body: { grammar: 1 } },
      record,
    );
    expect(bad).toMatchObject({
      errors: expect.arrayContaining([expect.objectContaining({ code: 'GRAMMAR_INVALID' })]),
    });
    const unique = Object.assign(new Error('dup'), { code: '23505' });
    const raced = grammarsSetup({ insertError: new Error('wrapped', { cause: unique }) });
    expect(
      await raced.source.saveDraft(
        { editype: 'json', messageType: 'r', extendsId: SHARED, body: overlay },
        raced.record,
      ),
    ).toMatchObject({ errors: [{ code: 'CONFLICT' }] });
    const broken = grammarsSetup({ insertError: new Error('down') });
    await expect(
      broken.source.saveDraft(
        { editype: 'json', messageType: 'r', extendsId: SHARED, body: overlay },
        broken.record,
      ),
    ).rejects.toThrow('down');
  });

  it('AC3 publish: next version, compile before commit, snapshot after; refusals publish nothing', async () => {
    const { source, record, calls, audits, rows } = grammarsSetup();
    expect(await source.publish('missing', record)).toBeNull();
    expect(await source.publish(SHARED, record)).toMatchObject({ errors: [{ code: 'CONFLICT' }] });
    const draft = await source.saveDraft(
      { editype: 'json', messageType: 's', extendsId: SHARED, body: overlay },
      record,
    );
    if (!('ok' in draft)) throw new Error('not saved');
    expect(await source.publish(draft.ok.id, record)).toMatchObject({
      ok: { status: 'published', version: 1 },
    });
    expect(calls).toEqual({ compile: 1, publish: 1 });
    expect(audits.at(-1)).toMatchObject({ action: 'publishGrammar', before: { status: 'draft' } });
    // An overlay on a draft base, or a stale version, is refused.
    const base = await source.saveDraft(
      { editype: 'json', messageType: 't', extendsId: SHARED, body: overlay },
      record,
    );
    if (!('ok' in base)) throw new Error('not saved');
    const child = await source.saveDraft(
      { editype: 'json', messageType: 'u', extendsId: base.ok.id, body: overlay },
      record,
    );
    if (!('ok' in child)) throw new Error('not saved');
    expect(await source.publish(child.ok.id, record)).toMatchObject({
      errors: [{ message: 'Publish the base grammar first' }],
    });
    rows.push({
      ...(rows.find((r) => r.id === base.ok.id) as GrammarRow),
      id: 'later',
      version: 5,
      status: 'published',
    });
    expect(await source.publish(base.ok.id, record)).toMatchObject({
      errors: [{ message: 'A later version of this message type exists' }],
    });
    expect(calls.publish).toBe(1);
  });

  it('REQ-ARC-006 a publish that would not compile is refused with a user error', async () => {
    const { source, record, calls } = grammarsSetup({
      compileError: new SpurError('CONFIG_INVALID', 'rule broken'),
    });
    const draft = await source.saveDraft(
      { editype: 'json', messageType: 'v', extendsId: SHARED, body: overlay },
      record,
    );
    if (!('ok' in draft)) throw new Error('not saved');
    expect(await source.publish(draft.ok.id, record)).toMatchObject({
      errors: [{ field: ['id'], code: 'CONFIG_INVALID' }],
    });
    expect(calls.publish).toBe(0);
    const failing = grammarsSetup({ compileError: new Error('db down') });
    const d2 = await failing.source.saveDraft(
      { editype: 'json', messageType: 'v', extendsId: SHARED, body: overlay },
      failing.record,
    );
    if (!('ok' in d2)) throw new Error('not saved');
    await expect(failing.source.publish(d2.ok.id, failing.record)).rejects.toThrow('db down');
  });

  it('REQ-GRM-004 parseSample: a missing grammar, an oversized sample and a broken grammar', async () => {
    const { source, blobs, rows } = grammarsSetup();
    expect(await source.parseSample('missing', 'k')).toBeNull();
    await blobs.put('big', new Uint8Array(10 * 1024 * 1024 + 1), {
      tenantId: T.acme,
      artifactId: 'a',
      contentType: 'x',
    });
    expect(await source.parseSample(SHARED, 'big')).toMatchObject({
      ok: false,
      issues: [{ code: 'SAMPLE_TOO_LARGE' }],
    });
    await blobs.put('small', new TextEncoder().encode('{}'), {
      tenantId: T.acme,
      artifactId: 'a',
      contentType: 'x',
    });
    rows.push({ ...(rows[1] as GrammarRow), id: 'broken', extendsId: 'gone' });
    rows.push({
      ...(rows[1] as GrammarRow),
      id: 'gone',
      messageType: 'gone',
      body: { grammar: 1 },
    });
    expect(await source.parseSample('broken', 'small')).toMatchObject({
      ok: false,
      issues: [{ code: 'GRAMMAR_INVALID' }],
    });
  });
});

function codeListsRepo(
  lists: CodeListRow[],
  entries: Map<string, CodeListEntryRow[]>,
): CodeListsRepository {
  return {
    list: async () => [...lists],
    getMany: async (_tx, ids) => lists.filter((l) => ids.includes(l.id)),
    codeTaken: async (_tx, code, except) => lists.some((l) => l.code === code && l.id !== except),
    insert: async (_tx, row) => {
      lists.push(row as CodeListRow);
    },
    update: async (_tx, id, values) => {
      Object.assign(lists.find((l) => l.id === id) as CodeListRow, values);
    },
    touch: async (_tx, id, updatedAt) => {
      (lists.find((l) => l.id === id) as CodeListRow).updatedAt = updatedAt;
    },
    entries: async (_tx, id, search) =>
      (entries.get(id) ?? []).filter((e) => search === undefined || e.key.includes(search)),
    replaceEntries: async (_tx, _t, id, rows) => {
      entries.set(id, [...rows]);
    },
    mergeEntries: async (_tx, _t, id, rows) => {
      const current = new Map((entries.get(id) ?? []).map((e) => [e.key, e]));
      for (const r of rows) current.set(r.key, r);
      entries.set(
        id,
        [...current.values()].sort((a, b) => (a.key < b.key ? -1 : 1)),
      );
    },
  };
}

function listsSetup(compileError: unknown = null) {
  const lists: CodeListRow[] = [];
  const entries = new Map<string, CodeListEntryRow[]>();
  const blobs = new MemoryBlobStore({ clock });
  const { p, calls } = publisher(compileError);
  const audits: AuditEntry[] = [];
  const record = async (entry: AuditEntry) => {
    audits.push(entry);
  };
  const source = databaseCodeListsSource(
    { db, codeLists: codeListsRepo(lists, entries), blobs, clock, publisher: p },
    T.acme,
  );
  const stage = async (key: string, bytes: Uint8Array | string) =>
    blobs.put(key, typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes, {
      tenantId: T.acme,
      artifactId: 'a',
      contentType: 'text/csv',
    });
  return { lists, entries, calls, audits, record, source, stage };
}

describe('WP-503 code lists source', () => {
  it('REQ-CL-001 upsert creates and updates with entries, audits and publishes each change', async () => {
    const { source, record, audits, calls } = listsSetup();
    const created = await source.upsert(
      { code: 'UOM', name: 'Units', columns: ['v'], entries: [{ key: 'A', values: { v: '1' } }] },
      record,
    );
    if (!('ok' in created)) throw new Error('not created');
    expect(await source.list()).toHaveLength(1);
    expect(await source.getCodeLists([created.ok.id, 'x'])).toEqual([expect.any(Object), null]);
    expect(await source.entries(created.ok.id, null)).toEqual([{ key: 'A', values: { v: '1' } }]);
    expect(await source.entries('missing', null)).toEqual([]);
    expect(
      await source.upsert(
        { id: created.ok.id, code: 'UOM', name: 'U2', columns: ['v', 'w'] },
        record,
      ),
    ).toMatchObject({
      ok: { name: 'U2', columns: ['v', 'w'] },
    });
    expect(await source.entries(created.ok.id, 'A')).toHaveLength(1);
    expect(audits.map((a) => a.action)).toEqual(['upsertCodeList', 'upsertCodeList']);
    expect(audits[1]?.before).toMatchObject({ name: 'Units', entries: [{ key: 'A' }] });
    expect(calls).toEqual({ compile: 2, publish: 2 });
  });

  it('REQ-CL-001 upsert refuses an unknown id, a taken code and columns that orphan values', async () => {
    const { source, record, calls } = listsSetup();
    expect(
      await source.upsert({ id: 'nope', code: 'A', name: 'A', columns: ['v'] }, record),
    ).toMatchObject({
      errors: [{ code: 'NOT_FOUND' }],
    });
    const a = await source.upsert(
      { code: 'A', name: 'A', columns: ['v'], entries: [{ key: 'K', values: { v: '1' } }] },
      record,
    );
    if (!('ok' in a)) throw new Error('not created');
    expect(await source.upsert({ code: 'A', name: 'B', columns: ['v'] }, record)).toMatchObject({
      errors: [{ field: ['input', 'code'], code: 'CONFLICT' }],
    });
    expect(
      await source.upsert({ id: a.ok.id, code: 'A', name: 'A', columns: ['w'] }, record),
    ).toMatchObject({
      errors: [{ field: ['input', 'columns'] }],
    });
    expect(calls.publish).toBe(1);
  });

  it('REQ-CL-001 importCsv merges and replaces; bad files and a missing list publish nothing', async () => {
    const { source, record, calls, stage, audits } = listsSetup();
    const list = await source.upsert(
      { code: 'L', name: 'L', columns: ['v'], entries: [{ key: 'A', values: { v: '1' } }] },
      record,
    );
    if (!('ok' in list)) throw new Error('not created');
    const id = list.ok.id;
    expect(await source.importCsv('missing', 'k', 'merge', record)).toBeNull();
    expect(await source.importCsv(id, 'absent', 'merge', record)).toMatchObject({
      errors: [{ code: 'NOT_FOUND' }],
    });
    await stage('big', new Uint8Array(10 * 1024 * 1024 + 1));
    expect(await source.importCsv(id, 'big', 'merge', record)).toMatchObject({
      errors: [{ message: expect.stringContaining('larger') }],
    });
    await stage('latin', new Uint8Array([0x6b, 0x2c, 0x76, 0x0a, 0xe9]));
    expect(await source.importCsv(id, 'latin', 'merge', record)).toMatchObject({
      errors: [{ message: 'The file is not UTF-8 text' }],
    });
    await stage('bad', 'k,v\n"open\n');
    expect(await source.importCsv(id, 'bad', 'merge', record)).toMatchObject({
      errors: [{ message: expect.stringContaining('Line 2') }],
    });
    expect(calls.publish).toBe(1);

    await stage('merge', 'k,v\nB,2\n');
    expect(await source.importCsv(id, 'merge', 'merge', record)).toMatchObject({ ok: { id } });
    expect((await source.entries(id, null)).map((e) => e.key)).toEqual(['A', 'B']);
    expect(audits.at(-1)?.after).toMatchObject({ entryCount: 2, mode: 'merge', rows: 1 });
    await stage('replace', 'k,v\nC,3\n');
    await source.importCsv(id, 'replace', 'replace', record);
    expect((await source.entries(id, null)).map((e) => e.key)).toEqual(['C']);
    expect(calls.publish).toBe(3);
  });

  it('REQ-CL-003 an import that would not compile is refused and not published', async () => {
    const { source, record, calls, stage, lists } = listsSetup(
      new SpurError('CONFIG_INVALID', 'bad'),
    );
    lists.push({
      id: 'L1',
      tenantId: T.acme,
      code: 'X',
      name: 'X',
      columns: ['v'],
      updatedAt: new Date(),
    });
    await stage('ok', 'k,v\nA,1\n');
    expect(await source.importCsv('L1', 'ok', 'merge', record)).toMatchObject({
      errors: [{ field: ['uploadKey'], code: 'CONFIG_INVALID' }],
    });
    expect(calls.publish).toBe(0);
  });
});

describe('WP-503 config source helpers', () => {
  it('isUniqueViolation follows causes; readBlob stops past the limit', async () => {
    expect(
      isUniqueViolation(
        new Error('x', { cause: Object.assign(new Error('y'), { code: '23505' }) }),
      ),
    ).toBe(true);
    expect(isUniqueViolation('23505')).toBe(false);
    const blobs = new MemoryBlobStore({ clock });
    await blobs.put('k', new Uint8Array(5), {
      tenantId: T.acme,
      artifactId: 'a',
      contentType: 'x',
    });
    expect(await readBlob(blobs, 'k', 4)).toBeNull();
    expect(await readBlob(blobs, 'k', 5)).toHaveLength(5);
  });
});
