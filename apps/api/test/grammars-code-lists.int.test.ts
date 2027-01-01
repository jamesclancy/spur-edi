import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createGrammarsRepository, withTenant } from '@spur/db';
import { codeList, codeListEntry, grammar } from '@spur/db/schema';
import { generateDirectory } from '@spur/edifact-directory';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { configPublisher } from '../src/sources/config-shared.ts';
import { databaseGrammarsSource } from '../src/sources/grammars.ts';
import {
  type ConfigEnv,
  codes,
  headersFor,
  probes,
  type Role,
  readFixture,
  startConfigEnv,
  T,
  U,
} from './config-env.ts';
import { gql } from './fakes.ts';

// WP-503 part 1 (grammars and code lists) against Testcontainers Postgres (WP-005 migrations and
// seed, as spur_app under RLS), the memory blob store, the real grammar loader and codecs, and
// mock-oauth2-server tokens (config-env.ts).
const env = inject('env');
let ctx: ConfigEnv;
const as = headersFor(env);
const { rows, snapshotVersion, auditCount, lastAudit, stage } = probes(() => ctx);

/** One valid and one invalid golden input per v1 editype. */
const EDITYPES = [
  {
    editype: 'edifact',
    valid: 'edifact/orders-default/input.edi',
    invalid: 'edifact/count-unt-wrong/input.edi',
  },
  {
    editype: 'x12',
    valid: 'x12/demo-canonical/input.x12',
    invalid: 'x12/count-se-wrong/input.x12',
  },
  {
    editype: 'csv',
    valid: 'csv/order-canonical/input.csv',
    invalid: 'csv/order-unknown-record/input.csv',
  },
  {
    editype: 'fixed',
    valid: 'fixed/order-canonical/input.txt',
    invalid: 'fixed/order-unknown-record/input.txt',
  },
  {
    editype: 'xml',
    valid: 'xml/order-canonical/input.xml',
    invalid: 'xml/order-syntax-error/input.xml',
  },
  {
    editype: 'json',
    valid: 'json/order-canonical/input.json',
    invalid: 'json/order-syntax-error/input.json',
  },
] as const;

const globexGrammar = randomUUID();
const globexList = randomUUID();
let shared: ConfigEnv['shared'];
let yoga: ConfigEnv['yoga'];
let snapshots: ConfigEnv['snapshots'];

beforeAll(async () => {
  ctx = await startConfigEnv(env, 'spur_wp503');
  ({ shared, yoga, snapshots } = ctx);
  await withTenant(ctx.owner.db, T.globex, async (tx) => {
    await tx.insert(grammar).values({
      id: globexGrammar,
      tenantId: T.globex,
      editype: 'json',
      messageType: 'globex_order',
      version: 1,
      status: 'draft',
      extendsId: null,
      body: { grammar: 1 },
      checksum: 'x',
    });
    await tx.insert(codeList).values({
      id: globexList,
      tenantId: T.globex,
      code: 'GLOBEX',
      name: 'Globex',
      columns: ['v'],
      updatedAt: new Date(),
    });
    await tx
      .insert(codeListEntry)
      .values({ tenantId: T.globex, listId: globexList, key: 'A', values: { v: '1' } });
  });
});
afterAll(async () => {
  await ctx?.close();
});

const GRAMMAR_FIELDS = 'id editype messageType version status shared checksum title extends { id }';
const SAVE = `mutation ($input: GrammarInput!) {
  saveGrammarDraft(input: $input) { grammar { ${GRAMMAR_FIELDS} } errors { field code message } }
}`;
const PUBLISH = `mutation ($id: ID!) {
  publishGrammar(id: $id) { grammar { ${GRAMMAR_FIELDS} } errors { field code message } }
}`;
const PARSE = `mutation ($grammarId: ID!, $uploadKey: String!) {
  parseSample(grammarId: $grammarId, uploadKey: $uploadKey) {
    ok documents tree issues { code severity message recordId path fieldAddr line byteOffset }
  }
}`;
const UPSERT_LIST = `mutation ($input: CodeListInput!) {
  upsertCodeList(input: $input) {
    codeList { id code name columns entries(first: 200) { edges { node { key values } } } }
    errors { field code message }
  }
}`;
const IMPORT = `mutation ($codeListId: ID!, $uploadKey: String!, $mode: ImportMode!) {
  importCodeListCsv(codeListId: $codeListId, uploadKey: $uploadKey, mode: $mode) {
    codeList { id entries(first: 200) { edges { node { key values } } } }
    errors { field code message }
  }
}`;

/** A JSON overlay body on the shared JSON order pack. */
const overlayBody = (title: string) => ({ grammar: 1, title, extends: null });
let counter = 0;
const uniqueType = (prefix: string) => `${prefix}_${++counter}_${randomBytes(3).toString('hex')}`;

async function saveDraft(input: Record<string, unknown>, role: Role = 'developer') {
  const r = await gql(yoga, SAVE, await as(role), { input });
  expect(r.body.errors).toBeUndefined();
  return r.body.data.saveGrammarDraft as {
    grammar: Record<string, unknown> & { id: string; version: number };
    errors: { field: string[]; code: string; message: string }[];
  };
}

describe('AC1 REQ-GRM-001 saveGrammarDraft validates the body against grammar.v1.json', () => {
  it('REQ-GRM-001 a body that fails the schema returns user errors pointing into body', async () => {
    const payload = await saveDraft({
      editype: 'JSON',
      messageType: uniqueType('bad'),
      body: {
        grammar: 2,
        syntax: { charset: 'utf-8' },
        records: { R: { fields: 'x' } },
        structure: [],
      },
    });
    expect(payload.grammar).toBeNull();
    expect(payload.errors.length).toBeGreaterThan(0);
    for (const e of payload.errors) {
      expect(e.code).toBe('GRAMMAR_INVALID');
      expect(e.field.slice(0, 2)).toEqual(['input', 'body']);
    }
    expect(payload.errors.some((e) => e.field.length > 2)).toBe(true);
  });

  it('REQ-GRM-001 a valid body saves as a draft with version 1 and a checksum', async () => {
    const messageType = uniqueType('own');
    const payload = await saveDraft({
      editype: 'JSON',
      messageType,
      extendsId: shared.json,
      body: overlayBody('Own order'),
    });
    expect(payload.errors).toEqual([]);
    expect(payload.grammar).toMatchObject({
      editype: 'JSON',
      messageType,
      version: 1,
      status: 'DRAFT',
      shared: false,
      title: 'Own order',
      extends: { id: shared.json },
    });
    expect(payload.grammar.checksum).toMatch(/^[0-9a-f]{64}$/);
    // The stored body carries the row's identity (SPEC-Q-245).
    const [row] = await rows(
      T.acme,
      sql`select body from grammar where id = ${payload.grammar.id}`,
    );
    expect(row?.body).toMatchObject({
      editype: 'json',
      messageType,
      version: 1,
      extends: 'json/acme_order_v1@1',
    });
  });
});

describe('AC2 REQ-GRM-002 REQ-SEC-001 extendsId stays within the tenant and shared packs', () => {
  it("REQ-SEC-001 extendsId of another tenant's grammar returns a user error", async () => {
    const payload = await saveDraft({
      editype: 'JSON',
      messageType: uniqueType('x'),
      extendsId: globexGrammar,
      body: overlayBody('x'),
    });
    expect(payload.grammar).toBeNull();
    expect(payload.errors).toEqual([
      expect.objectContaining({ field: ['input', 'extendsId'], code: 'NOT_FOUND' }),
    ]);
  });

  it('REQ-GRM-002 a shared pack and an own grammar are accepted as bases', async () => {
    const base = await saveDraft({
      editype: 'JSON',
      messageType: uniqueType('base'),
      extendsId: shared.json,
      body: overlayBody('base'),
    });
    expect(base.errors).toEqual([]);
    const own = await saveDraft({
      editype: 'JSON',
      messageType: uniqueType('child'),
      extendsId: base.grammar.id,
      body: overlayBody('child'),
    });
    expect(own.errors).toEqual([]);
    expect(own.grammar.extends).toEqual({ id: base.grammar.id });
  });
});

describe('AC3 publishGrammar and immutability', () => {
  it('AC3 publishGrammar yields PUBLISHED, the next version and a checksum; republish and edits are refused', async () => {
    const messageType = uniqueType('pub');
    const first = await saveDraft({
      editype: 'JSON',
      messageType,
      extendsId: shared.json,
      body: overlayBody('v1'),
    });
    const published = await gql(yoga, PUBLISH, await as('developer'), { id: first.grammar.id });
    expect(published.body.data.publishGrammar.errors).toEqual([]);
    expect(published.body.data.publishGrammar.grammar).toMatchObject({
      status: 'PUBLISHED',
      version: 1,
    });
    expect(published.body.data.publishGrammar.grammar.checksum).toMatch(/^[0-9a-f]{64}$/);

    const again = await gql(yoga, PUBLISH, await as('developer'), { id: first.grammar.id });
    expect(again.body.data.publishGrammar).toMatchObject({
      grammar: null,
      errors: [{ code: 'CONFLICT' }],
    });
    const edit = await saveDraft({
      id: first.grammar.id,
      editype: 'JSON',
      messageType,
      extendsId: shared.json,
      body: overlayBody('changed'),
    });
    expect(edit).toMatchObject({
      grammar: null,
      errors: [{ field: ['input', 'id'], code: 'CONFLICT' }],
    });

    // A new draft is a new row with the next version.
    const second = await saveDraft({
      editype: 'JSON',
      messageType,
      extendsId: shared.json,
      body: overlayBody('v2'),
    });
    expect(second.grammar.id).not.toBe(first.grammar.id);
    expect(second.grammar.version).toBe(2);
    const p2 = await gql(yoga, PUBLISH, await as('developer'), { id: second.grammar.id });
    expect(p2.body.data.publishGrammar.grammar).toMatchObject({ status: 'PUBLISHED', version: 2 });
    const [v1] = await rows(
      T.acme,
      sql`select status, body from grammar where id = ${first.grammar.id}`,
    );
    expect(v1).toMatchObject({
      status: 'published',
      body: expect.objectContaining({ title: 'v1' }),
    });
  });
});

describe('Q-245 a draft is never stranded by a later version', () => {
  it('Q-245 a newer shared pack renumbers the draft on save by id and on publish', async () => {
    const messageType = uniqueType('strand');
    const draft = await saveDraft({
      editype: 'JSON',
      messageType,
      extendsId: shared.json,
      body: overlayBody('draft'),
    });
    expect(draft.grammar.version).toBe(1);
    // The owner loads newer shared packs of the same message type (Q-004).
    const sharedPack = async (version: number) => {
      const [pack] = await rows(T.acme, sql`select body from grammar where id = ${shared.json}`);
      await ctx.owner.db.insert(grammar).values({
        id: randomUUID(),
        tenantId: null,
        editype: 'json',
        messageType,
        version,
        status: 'published',
        extendsId: null,
        body: { ...(pack?.body as Record<string, unknown>), messageType, version },
        checksum: 'x',
      });
    };
    await sharedPack(4);
    const saved = await saveDraft({
      id: draft.grammar.id,
      editype: 'JSON',
      messageType,
      extendsId: shared.json,
      body: overlayBody('saved again'),
    });
    expect(saved.errors).toEqual([]);
    expect(saved.grammar).toMatchObject({ id: draft.grammar.id, version: 5, status: 'DRAFT' });
    await sharedPack(9);
    const published = await gql(yoga, PUBLISH, await as('developer'), { id: draft.grammar.id });
    expect(published.body.data.publishGrammar.errors).toEqual([]);
    expect(published.body.data.publishGrammar.grammar).toMatchObject({
      id: draft.grammar.id,
      status: 'PUBLISHED',
      version: 10,
    });
    const [row] = await rows(
      T.acme,
      sql`select version, body->>'version' as body_version from grammar where id = ${draft.grammar.id}`,
    );
    expect(row).toEqual({ version: 10, body_version: '10' });
    const audit = await lastAudit(T.acme, 'publishGrammar', draft.grammar.id);
    expect(audit.before).toMatchObject({ version: 5 });
    expect(audit.after).toMatchObject({ version: 10 });
  });
});

describe('WP-719 AC3 a tenant grammar never shadows a shared grammar it does not extend', () => {
  /** A shared pack (tenant_id null) of `messageType` at `version`, written by the owner (Q-004). */
  const sharedPack = async (messageType: string, version: number) => {
    const [pack] = await rows(T.acme, sql`select body from grammar where id = ${shared.json}`);
    const id = randomUUID();
    await ctx.owner.db.insert(grammar).values({
      id,
      tenantId: null,
      editype: 'json',
      messageType,
      version,
      status: 'published',
      extendsId: null,
      body: { ...(pack?.body as Record<string, unknown>), messageType, version },
      checksum: 'x',
    });
    return id;
  };

  /** A tenant draft of a new message type at version 1, extending another shared grammar. */
  const draftAtOne = async (prefix: string) => {
    const messageType = uniqueType(prefix);
    const draft = await saveDraft({
      editype: 'JSON',
      messageType,
      extendsId: shared.json,
      body: overlayBody('draft'),
    });
    expect(draft.grammar.version).toBe(1);
    return { messageType, id: draft.grammar.id };
  };

  it('WP-719 AC3 Q-877 a draft whose version a later shared pack holds is published at the next free version', async () => {
    const { messageType, id } = await draftAtOne('shadow');
    // A shared pack of the same name and version arrives after the draft was made.
    await sharedPack(messageType, 1);
    const r = await gql(yoga, PUBLISH, await as('developer'), { id });
    expect(r.body.data.publishGrammar.errors).toEqual([]);
    expect(r.body.data.publishGrammar.grammar).toMatchObject({
      id,
      status: 'PUBLISHED',
      version: 2,
    });
    const [row] = await rows(
      T.acme,
      sql`select status, version, body->>'version' as body_version from grammar where id = ${id}`,
    );
    expect(row).toEqual({ status: 'published', version: 2, body_version: '2' });
  });

  it('WP-719 AC3 Q-877 saving such a draft again renumbers it to the next free version', async () => {
    const { messageType, id } = await draftAtOne('resave');
    const base = await sharedPack(messageType, 1);
    // Extending the shared pack of its own name is now possible: the draft moves to version 2.
    const saved = await saveDraft({
      id,
      editype: 'JSON',
      messageType,
      extendsId: base,
      body: overlayBody('saved again'),
    });
    expect(saved.errors).toEqual([]);
    expect(saved.grammar).toMatchObject({ id, version: 2, status: 'DRAFT', extends: { id: base } });
  });

  it('WP-719 AC3 Q-877 a shared pack that lands while the publish runs answers CONFLICT', async () => {
    const { messageType, id } = await draftAtOne('race');
    const repo = createGrammarsRepository();
    let land = false;
    const source = databaseGrammarsSource(
      {
        db: ctx.app.db,
        // The pack commits right after the publish looked for another row at the draft's version.
        grammars: {
          ...repo,
          list: async (tx, filter) => {
            const found = await repo.list(tx, filter);
            if (land) {
              land = false;
              await sharedPack(messageType, 1);
            }
            return found;
          },
        },
        blobs: ctx.blobs,
        clock: { now: () => new Date() },
        publisher: configPublisher({
          db: ctx.app.db,
          snapshots: ctx.snapshots,
          clock: { now: () => new Date() },
        }),
        codeLists: async () => [],
      },
      T.acme,
    );
    land = true;
    const before = await snapshotVersion(T.acme);
    expect(await source.publish(id, async () => {})).toEqual({
      errors: [
        {
          field: ['id'],
          code: 'CONFLICT',
          message: `The shared grammar json/${messageType}@1 has this name and version, and the draft does not extend it`,
        },
      ],
    });
    const [row] = await rows(T.acme, sql`select status, version from grammar where id = ${id}`);
    expect(row).toEqual({ status: 'draft', version: 1 });
    expect(await snapshotVersion(T.acme)).toBe(before);
  });

  it('WP-719 AC3 a draft that extends the shared grammar of its name is published as before', async () => {
    const messageType = uniqueType('extend');
    const base = await sharedPack(messageType, 1);
    const draft = await saveDraft({
      editype: 'JSON',
      messageType,
      extendsId: base,
      body: overlayBody('overlay'),
    });
    expect(draft.errors).toEqual([]);
    const r = await gql(yoga, PUBLISH, await as('developer'), { id: draft.grammar.id });
    expect(r.body.data.publishGrammar.errors).toEqual([]);
    expect(r.body.data.publishGrammar.grammar).toMatchObject({
      status: 'PUBLISHED',
      version: 2,
      extends: { id: base },
    });
  });
});

describe('AC4 REQ-GRM-004 parseSample', () => {
  for (const e of EDITYPES) {
    it(`REQ-GRM-004 parseSample on a valid ${e.editype} sample returns ok, the document count and a tree`, async () => {
      const key = await stage(T.acme, 'sample', readFixture(e.valid));
      const r = await gql(yoga, PARSE, await as('developer'), {
        grammarId: shared[e.editype],
        uploadKey: key,
      });
      expect(r.body.errors).toBeUndefined();
      const result = r.body.data.parseSample;
      expect(result.issues.filter((i: { severity: string }) => i.severity === 'ERROR')).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.documents).toBeGreaterThanOrEqual(1);
      expect(result.tree).not.toBeNull();
    });

    it(`REQ-GRM-004 parseSample on an invalid ${e.editype} sample returns issues with their location`, async () => {
      const key = await stage(T.acme, 'sample', readFixture(e.invalid));
      const r = await gql(yoga, PARSE, await as('developer'), {
        grammarId: shared[e.editype],
        uploadKey: key,
      });
      expect(r.body.errors).toBeUndefined();
      const result = r.body.data.parseSample;
      expect(result.ok).toBe(false);
      const errors = result.issues.filter((i: { severity: string }) => i.severity === 'ERROR');
      expect(errors.length).toBeGreaterThan(0);
      for (const issue of errors) {
        expect(issue.code).toEqual(expect.any(String));
        expect(
          issue.line !== null ||
            issue.byteOffset !== null ||
            issue.recordId !== null ||
            issue.path !== null,
        ).toBe(true);
      }
    });
  }

  for (const e of EDITYPES) {
    it(`REQ-GRM-004 parseSample on an empty ${e.editype} sample is not ok and says no document was found`, async () => {
      const key = await stage(T.acme, 'sample', '');
      const r = await gql(yoga, PARSE, await as('developer'), {
        grammarId: shared[e.editype],
        uploadKey: key,
      });
      expect(r.body.errors).toBeUndefined();
      expect(r.body.data.parseSample).toMatchObject({ ok: false, documents: 0, tree: null });
      expect(r.body.data.parseSample.issues).toContainEqual(
        expect.objectContaining({ code: 'NO_DOCUMENT', severity: 'ERROR' }),
      );
    });
  }

  it('REQ-GRM-004 parseSample on a staging key with nothing uploaded returns an issue, not a GraphQL error', async () => {
    const key = `t/${T.acme}/uploads/sample/${randomUUID()}`;
    const r = await gql(yoga, PARSE, await as('developer'), {
      grammarId: shared.edifact,
      uploadKey: key,
    });
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.parseSample).toEqual({
      ok: false,
      documents: 0,
      tree: null,
      issues: [expect.objectContaining({ code: 'UPLOAD_NOT_FOUND', severity: 'ERROR' })],
    });
  });

  it('REQ-GRM-004 parseSample applies the overlays of a draft', async () => {
    const draft = await saveDraft({
      editype: 'JSON',
      messageType: uniqueType('overlay'),
      extendsId: shared.json,
      body: overlayBody('overlay'),
    });
    const key = await stage(T.acme, 'sample', readFixture('json/order-canonical/input.json'));
    const r = await gql(yoga, PARSE, await as('developer'), {
      grammarId: draft.grammar.id,
      uploadKey: key,
    });
    expect(r.body.data.parseSample).toMatchObject({ ok: true, documents: 1 });
  });
});

describe('AC9 REQ-CL-001 importCodeListCsv', () => {
  let listId: string;
  const entries = async () => {
    const r = await gql(
      yoga,
      `query ($id: ID!) { codeList(id: $id) { entries(first: 200) { edges { node { key values } } } } }`,
      await as('viewer'),
      { id: listId },
    );
    return r.body.data.codeList.entries.edges.map((e: { node: unknown }) => e.node);
  };

  beforeAll(async () => {
    const r = await gql(yoga, UPSERT_LIST, await as('developer'), {
      input: {
        code: uniqueType('UOM'),
        name: 'Units',
        columns: ['x12', 'name'],
        entries: [
          { key: 'KG', values: { x12: 'KG', name: 'Kilogram' } },
          { key: 'EA', values: { x12: 'EA', name: 'Each' } },
        ],
      },
    });
    expect(r.body.data.upsertCodeList.errors).toEqual([]);
    listId = r.body.data.upsertCodeList.codeList.id;
  });

  it('REQ-CL-001 MERGE updates existing keys and adds new ones', async () => {
    const key = await stage(
      T.acme,
      'code_list_csv',
      'code,name,x12\r\nKG,Kilo,KGM\r\n"PC","Piece, single",PCE\r\n',
    );
    const r = await gql(yoga, IMPORT, await as('developer'), {
      codeListId: listId,
      uploadKey: key,
      mode: 'MERGE',
    });
    expect(r.body.data.importCodeListCsv.errors).toEqual([]);
    expect(await entries()).toEqual([
      { key: 'EA', values: { x12: 'EA', name: 'Each' } },
      { key: 'KG', values: { x12: 'KGM', name: 'Kilo' } },
      { key: 'PC', values: { x12: 'PCE', name: 'Piece, single' } },
    ]);
  });

  it('REQ-CL-001 REPLACE leaves exactly the CSV rows', async () => {
    const key = await stage(T.acme, 'code_list_csv', 'key,x12,name\nLB,LBR,Pound\n');
    const r = await gql(yoga, IMPORT, await as('developer'), {
      codeListId: listId,
      uploadKey: key,
      mode: 'REPLACE',
    });
    expect(r.body.data.importCodeListCsv.errors).toEqual([]);
    expect(await entries()).toEqual([{ key: 'LB', values: { x12: 'LBR', name: 'Pound' } }]);
  });

  it('REQ-CL-001 a bad row returns a user error naming its line and writes nothing', async () => {
    const before = await snapshotVersion(T.acme);
    const key = await stage(T.acme, 'code_list_csv', 'key,x12,name\nOZ,ONZ,Ounce\nTN,TNE\n');
    const r = await gql(yoga, IMPORT, await as('developer'), {
      codeListId: listId,
      uploadKey: key,
      mode: 'REPLACE',
    });
    expect(r.body.data.importCodeListCsv.codeList).toBeNull();
    expect(r.body.data.importCodeListCsv.errors).toEqual([
      expect.objectContaining({ field: ['uploadKey'], message: expect.stringContaining('Line 3') }),
    ]);
    expect(await entries()).toEqual([{ key: 'LB', values: { x12: 'LBR', name: 'Pound' } }]);
    expect(await snapshotVersion(T.acme)).toBe(before);
  });

  it('REQ-CL-001 a header that does not match the columns is refused on line 1', async () => {
    const key = await stage(T.acme, 'code_list_csv', 'key,x12\nKG,KGM\n');
    const r = await gql(yoga, IMPORT, await as('developer'), {
      codeListId: listId,
      uploadKey: key,
      mode: 'MERGE',
    });
    expect(r.body.data.importCodeListCsv.errors[0].message).toContain('Line 1');
  });
});

describe('AC10 REQ-ARC-006 REQ-CL-003 snapshot publish', () => {
  it('REQ-ARC-006 publishGrammar bumps the snapshot by one and the snapshot holds the grammar', async () => {
    const draft = await saveDraft({
      editype: 'JSON',
      messageType: uniqueType('snap'),
      extendsId: shared.json,
      body: overlayBody('snap'),
    });
    const before = await snapshotVersion(T.acme);
    const saved = await snapshotVersion(T.acme);
    expect(saved).toBe(before); // saveGrammarDraft did not publish
    await gql(yoga, PUBLISH, await as('developer'), { id: draft.grammar.id });
    expect(await snapshotVersion(T.acme)).toBe(before + 1);
    const config = await snapshots.current(T.acme);
    expect(config.grammars.map((g) => g.id)).toContain(draft.grammar.id);
  });

  it('REQ-ARC-006 saveGrammarDraft does not bump the snapshot', async () => {
    const before = await snapshotVersion(T.acme);
    await saveDraft({
      editype: 'JSON',
      messageType: uniqueType('nosnap'),
      extendsId: shared.json,
      body: overlayBody('n'),
    });
    expect(await snapshotVersion(T.acme)).toBe(before);
  });

  it('REQ-CL-003 upsertCodeList and importCodeListCsv each bump the snapshot by one with the change', async () => {
    const code = uniqueType('SNAP');
    const before = await snapshotVersion(T.acme);
    const r = await gql(yoga, UPSERT_LIST, await as('developer'), {
      input: { code, name: 'Snap', columns: ['v'], entries: [{ key: 'A', values: { v: '1' } }] },
    });
    const id = r.body.data.upsertCodeList.codeList.id;
    expect(await snapshotVersion(T.acme)).toBe(before + 1);
    expect(
      (await snapshots.current(T.acme)).codeLists.find((l) => l.code === code)?.entries,
    ).toEqual({ A: { v: '1' } });
    const key = await stage(T.acme, 'code_list_csv', 'key,v\nB,2\n');
    await gql(yoga, IMPORT, await as('developer'), {
      codeListId: id,
      uploadKey: key,
      mode: 'MERGE',
    });
    expect(await snapshotVersion(T.acme)).toBe(before + 2);
    expect(
      (await snapshots.current(T.acme)).codeLists.find((l) => l.code === code)?.entries,
    ).toEqual({
      A: { v: '1' },
      B: { v: '2' },
    });
  });
});

describe('AC11 REQ-API-008 every mutation writes one audit event with before and after', () => {
  it('REQ-API-008 saveGrammarDraft and publishGrammar', async () => {
    const draft = await saveDraft({
      editype: 'JSON',
      messageType: uniqueType('aud'),
      extendsId: shared.json,
      body: overlayBody('a'),
    });
    expect(await auditCount(T.acme, 'saveGrammarDraft', draft.grammar.id)).toBe(1);
    const created = await lastAudit(T.acme, 'saveGrammarDraft', draft.grammar.id);
    expect(created.before).toBeNull();
    expect(created.after).toMatchObject({ status: 'draft', version: 1 });
    expect(created.actor_id).toBe(U.developer);
    await gql(yoga, PUBLISH, await as('developer'), { id: draft.grammar.id });
    expect(await auditCount(T.acme, 'publishGrammar', draft.grammar.id)).toBe(1);
    const pub = await lastAudit(T.acme, 'publishGrammar', draft.grammar.id);
    expect(pub.before).toMatchObject({ status: 'draft' });
    expect(pub.after).toMatchObject({ status: 'published' });
  });

  it('REQ-API-008 upsertCodeList and importCodeListCsv', async () => {
    const r = await gql(yoga, UPSERT_LIST, await as('developer'), {
      input: {
        code: uniqueType('AUD'),
        name: 'A',
        columns: ['v'],
        entries: [{ key: 'A', values: { v: '1' } }],
      },
    });
    const list = r.body.data.upsertCodeList.codeList;
    await gql(yoga, UPSERT_LIST, await as('developer'), {
      input: {
        id: list.id,
        code: list.code,
        name: 'B',
        columns: ['v'],
        entries: [{ key: 'A', values: { v: '2' } }],
      },
    });
    expect(await auditCount(T.acme, 'upsertCodeList', list.id)).toBe(2);
    const update = await lastAudit(T.acme, 'upsertCodeList', list.id);
    expect(update.before).toMatchObject({ name: 'A', entries: [{ key: 'A', values: { v: '1' } }] });
    expect(update.after).toMatchObject({ name: 'B', entries: [{ key: 'A', values: { v: '2' } }] });
    const key = await stage(T.acme, 'code_list_csv', 'key,v\nB,2\n');
    await gql(yoga, IMPORT, await as('developer'), {
      codeListId: list.id,
      uploadKey: key,
      mode: 'MERGE',
    });
    expect(await auditCount(T.acme, 'importCodeListCsv', list.id)).toBe(1);
    const imported = await lastAudit(T.acme, 'importCodeListCsv', list.id);
    expect(imported.before).toMatchObject({ entryCount: 1 });
    expect(imported.after).toMatchObject({ entryCount: 2, mode: 'merge', rows: 1 });
  });
});

describe('AC12 REQ-SEC-001 cross-tenant', () => {
  it("REQ-SEC-001 tenant A cannot read tenant B's grammars or code lists", async () => {
    const dev = await as('developer');
    const g = await gql(yoga, `query ($id: ID!) { grammar(id: $id) { id } }`, dev, {
      id: globexGrammar,
    });
    expect(g.body.data.grammar).toBeNull();
    const list = await gql(yoga, `query ($id: ID!) { codeList(id: $id) { id } }`, dev, {
      id: globexList,
    });
    expect(list.body.data.codeList).toBeNull();
    const all = await gql(yoga, `{ grammars { id } codeLists { id } }`, dev);
    expect(all.body.data.grammars.map((x: { id: string }) => x.id)).not.toContain(globexGrammar);
    expect(all.body.data.codeLists.map((x: { id: string }) => x.id)).not.toContain(globexList);
  });

  it("REQ-SEC-001 tenant A cannot publish, parse with or import into tenant B's records", async () => {
    const dev = await as('developer');
    const pub = await gql(yoga, PUBLISH, dev, { id: globexGrammar });
    expect(codes(pub.body)).toEqual(['NOT_FOUND']);
    const sample = await stage(T.acme, 'sample', '{}');
    const parse = await gql(yoga, PARSE, dev, { grammarId: globexGrammar, uploadKey: sample });
    expect(codes(parse.body)).toEqual(['NOT_FOUND']);
    const csv = await stage(T.acme, 'code_list_csv', 'key,v\nB,2\n');
    const imp = await gql(yoga, IMPORT, dev, {
      codeListId: globexList,
      uploadKey: csv,
      mode: 'MERGE',
    });
    expect(codes(imp.body)).toEqual(['NOT_FOUND']);
    const [entry] = await rows(
      T.globex,
      sql`select count(*) as n from code_list_entry where list_id = ${globexList}`,
    );
    expect(Number(entry?.n)).toBe(1);
  });

  it("REQ-SEC-001 tenant A cannot use an upload key under tenant B's prefix", async () => {
    const dev = await as('developer');
    const sample = await stage(T.globex, 'sample', readFixture('json/order-canonical/input.json'));
    const parse = await gql(yoga, PARSE, dev, { grammarId: shared.json, uploadKey: sample });
    expect(codes(parse.body)).toEqual(['BAD_USER_INPUT']);
    const list = (await gql(yoga, `{ codeLists { id } }`, dev)).body.data.codeLists[0].id;
    const csv = await stage(T.globex, 'code_list_csv', 'key,v\nB,2\n');
    const imp = await gql(yoga, IMPORT, dev, { codeListId: list, uploadKey: csv, mode: 'MERGE' });
    expect(imp.body.data.importCodeListCsv.errors).toEqual([
      expect.objectContaining({ field: ['uploadKey'], code: 'FIELD_INVALID' }),
    ]);
  });
});

/**
 * One message of the shared parser's invented D.96A-style fixture, as the console's directory
 * import saves it (WP-918): the grammar body and the code lists it names. No UNECE text (Q-1095).
 */
function inventedEdifactImport(messageType: string) {
  const folder = new URL(
    '../../../packages/edifact-directory/test/fixtures/d96a/',
    import.meta.url,
  );
  const members = Object.fromEntries(
    readdirSync(folder)
      .filter((f) => f.endsWith('.txt'))
      .map((f) => [f.slice(0, -'.txt'.length), readFileSync(new URL(f, folder), 'utf8')]),
  );
  const pack = generateDirectory(members);
  const body = JSON.parse(pack.files.get(`${messageType}.json`) ?? 'null') as Record<
    string,
    unknown
  >;
  const codes = new Set(JSON.stringify(body).match(/edifact_\w+/g) ?? []);
  const lists = [...codes].sort().map(
    (code) =>
      JSON.parse(pack.files.get(`codes/${code}.json`) ?? 'null') as {
        code: string;
        name: string;
        columns: string[];
        entries: Record<string, Record<string, string>>;
      },
  );
  return { body, lists };
}

describe('WP-918 AC2 Q-1095 a console EDIFACT directory import stays in its tenant', () => {
  it('WP-918 AC2 Q-1095 the draft and code lists saved in acme are not seen by globex', async () => {
    const { body, lists } = inventedEdifactImport('ZZMINI_D96A');
    const saved = await saveDraft({ editype: 'EDIFACT', messageType: 'ZZMINI_D96A', body });
    expect(saved.errors).toEqual([]);
    expect(saved.grammar).toMatchObject({ shared: false, status: 'DRAFT' });
    const dev = await as('developer');
    const listIds: string[] = [];
    for (const list of lists) {
      const input = {
        code: list.code,
        name: list.name,
        columns: list.columns,
        entries: Object.entries(list.entries).map(([key, values]) => ({ key, values })),
      };
      const r = await gql(yoga, UPSERT_LIST, dev, { input });
      expect(r.body.data.upsertCodeList.errors).toEqual([]);
      listIds.push(r.body.data.upsertCodeList.codeList.id);
    }
    expect(listIds).toHaveLength(lists.length);

    const [row] = await rows(
      T.acme,
      sql`select tenant_id from grammar where id = ${saved.grammar.id}`,
    );
    expect(row?.tenant_id).toBe(T.acme);

    const other = await as('viewer', 'globex');
    const g = await gql(yoga, `query ($id: ID!) { grammar(id: $id) { id } }`, other, {
      id: saved.grammar.id,
    });
    expect(g.body.data.grammar).toBeNull();
    const all = await gql(
      yoga,
      `{ grammars(includeArchived: true) { id messageType } codeLists(includeArchived: true) { id code } }`,
      other,
    );
    expect(all.body.errors).toBeUndefined();
    expect(
      all.body.data.grammars.filter(
        (x: { messageType: string }) => x.messageType === 'ZZMINI_D96A',
      ),
    ).toEqual([]);
    const otherLists = all.body.data.codeLists as { id: string; code: string }[];
    expect(
      otherLists.filter((l) => listIds.includes(l.id) || l.code.startsWith('edifact_')),
    ).toEqual([]);
    for (const id of listIds) {
      const list = await gql(yoga, `query ($id: ID!) { codeList(id: $id) { id } }`, other, { id });
      expect(list.body.data.codeList).toBeNull();
    }
  });
});

describe('AC13 section 15 role matrix', () => {
  const mutations = async () => {
    const sample = await stage(T.acme, 'sample', '{}');
    const csv = await stage(T.acme, 'code_list_csv', 'key,v\n');
    return [
      {
        query: SAVE,
        variables: { input: { editype: 'JSON', messageType: 'denied', body: overlayBody('d') } },
      },
      { query: PUBLISH, variables: { id: shared.json } },
      { query: PARSE, variables: { grammarId: shared.json, uploadKey: sample } },
      { query: UPSERT_LIST, variables: { input: { code: 'DENIED', name: 'd', columns: ['v'] } } },
      { query: IMPORT, variables: { codeListId: globexList, uploadKey: csv, mode: 'MERGE' } },
    ];
  };

  for (const role of ['operator', 'viewer'] as const) {
    it(`section 15 ${role}s get FORBIDDEN on every grammar and code list mutation and parseSample`, async () => {
      const headers = await as(role);
      for (const m of await mutations()) {
        const r = await gql(yoga, m.query, headers, m.variables);
        expect(codes(r.body), m.query).toEqual(['FORBIDDEN']);
      }
    });
  }

  it('section 15 viewers can read grammars and code lists', async () => {
    const r = await gql(yoga, `{ grammars { id shared } codeLists { id } }`, await as('viewer'));
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.grammars.some((g: { shared: boolean }) => g.shared)).toBe(true);
    expect(r.body.data.codeLists.length).toBeGreaterThan(0);
  });
});
