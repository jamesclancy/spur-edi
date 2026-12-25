import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applyConfigImport,
  applyMappingExtras,
  parseBundleEntities,
  splitMappingExtras,
} from '../src/repositories/bundle-import.ts';
import { BUNDLE_ENTITY_TYPES, type BundleIds } from '../src/repositories/bundles.ts';
import { withTenant } from '../src/tenant.ts';
import { fakeDb } from './fake-db.ts';

// WP-537 (Q-526, Q-582): a bundle mapping may carry one draft version and test cases with their
// input and expected bytes. Checked against a recording client; apps/api/test/bundle-drafts.int.test.ts
// runs the whole import against Postgres and the blob store.

const T = '01940000-0000-7000-8000-000000000001';
const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const ACTOR = id(0xa0);
const NOW = new Date('2026-12-25T10:00:00Z');
const M1 = id(0x70);
const V1 = id(0x71);

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const version = (n: number, source = `export default ${n};`) => ({
  version: n,
  source,
  compiledJs: 'c',
  sourceMap: null,
  sdkVersion: '1.0.0',
  sourceHash: sha(source),
  notes: null,
});
const MAPPING = {
  code: 'M',
  name: 'M',
  fromEditype: 'edifact',
  fromMessageType: 'ORDERS_D96A',
  toEditype: 'json',
  toMessageType: 'acme_order_v1',
  currentVersion: 1,
  versions: [version(1)],
};
const CASE = { name: 'pass', ctxFixture: { partner: 'RETAILCO' } };
const withBytes = (name: string, input = 'UNA', expected = '{}') => ({
  ...CASE,
  name,
  input: b64(input),
  expected: b64(expected),
});

const emptyBundle = () =>
  Object.fromEntries(BUNDLE_ENTITY_TYPES.map((t) => [t, [] as unknown[]])) as Record<
    (typeof BUNDLE_ENTITY_TYPES)[number],
    unknown[]
  >;
const bundleWith = (mapping: Record<string, unknown>) => ({
  ...emptyBundle(),
  mappings: [mapping],
});

describe('WP-537 Q-526 the bundle format carries drafts and test case bytes', () => {
  it('Q-526 REQ-SCR-011 a mapping with a draft and two test cases with bytes parses and splits', () => {
    const parsed = parseBundleEntities(
      bundleWith({
        ...MAPPING,
        draft: version(2),
        testCases: [withBytes('a', 'in-a', 'out-a'), withBytes('b', 'in-b', 'out-b'), CASE],
      }),
    );
    const { core, extras } = splitMappingExtras(parsed);
    // The diff and the entity writes see the mapping as before: no draft, test case metadata only.
    expect(core.mappings).toEqual([
      {
        ...MAPPING,
        testCases: [
          { name: 'a', ctxFixture: CASE.ctxFixture },
          { name: 'b', ctxFixture: CASE.ctxFixture },
          CASE,
        ],
      },
    ]);
    expect(extras).toEqual([
      {
        mapping: 'M',
        draft: version(2),
        testCases: [
          {
            name: 'a',
            ctxFixture: CASE.ctxFixture,
            input: new Uint8Array(Buffer.from('in-a')),
            expected: new Uint8Array(Buffer.from('out-a')),
          },
          {
            name: 'b',
            ctxFixture: CASE.ctxFixture,
            input: new Uint8Array(Buffer.from('in-b')),
            expected: new Uint8Array(Buffer.from('out-b')),
          },
        ],
      },
    ]);
  });

  it('Q-217 SPEC-Q-572 a bundle without drafts or test case bytes splits into itself and no extras', () => {
    const plain = { ...MAPPING, testCases: [CASE] };
    const parsed = parseBundleEntities(bundleWith(plain));
    const { core, extras } = splitMappingExtras(parsed);
    expect(core).toEqual(parsed);
    expect(core.mappings).toEqual([plain]);
    expect(extras).toEqual([]);
    const noCases = splitMappingExtras(parseBundleEntities(bundleWith(MAPPING)));
    expect(noCases.core.mappings).toEqual([MAPPING]);
    expect(noCases.extras).toEqual([]);
  });

  it.each([
    [
      'a draft whose sourceHash is not the SHA-256 of its source',
      { draft: { ...version(2), sourceHash: 'f'.repeat(64) } },
      'mappings M draft version 2 has a sourceHash that is not the SHA-256 of its source',
    ],
    [
      'a draft version equal to a published one',
      { draft: version(1, 'other') },
      'mappings M draft version 1 is not above every published version',
    ],
    [
      'a draft version below a published one',
      { versions: [version(1), version(3)], currentVersion: 3, draft: version(2) },
      'mappings M draft version 2 is not above every published version',
    ],
    [
      'an input file over the limit',
      { testCases: [withBytes('big', 'x'.repeat(17), '{}')] },
      'mappings M test case big: the input file is larger than 16 bytes',
    ],
    [
      'an expected file over the limit',
      { testCases: [withBytes('big', 'x', 'y'.repeat(17))] },
      'mappings M test case big: the expected file is larger than 16 bytes',
    ],
    [
      'an input without an expected file',
      { testCases: [{ ...CASE, input: b64('x') }] },
      'Invalid mappings entry in the bundle at 0.testCases.0',
    ],
    [
      'bytes that are not base64',
      { testCases: [{ ...CASE, input: 'not base64!', expected: b64('x') }] },
      'Invalid mappings entry in the bundle at 0.testCases.0.input',
    ],
    [
      'two test cases with bytes and one name',
      { testCases: [withBytes('same'), withBytes('same', 'other')] },
      'mappings M repeats the test case same',
    ],
    [
      'a draft with an unknown field',
      { draft: { ...version(2), status: 'draft' } },
      'Invalid mappings entry in the bundle at 0.draft',
    ],
  ])('Q-526 REQ-SEC-003 Q-217 point 5 refuses %s with CONFIG_INVALID', (_, extra, message) => {
    expect(() =>
      parseBundleEntities(bundleWith({ ...MAPPING, ...extra }), { testFileMaxBytes: 16 }),
    ).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        message: expect.stringContaining(message),
      }),
    );
  });

  it('Q-526 a draft for a mapping with no published version may be version 1', () => {
    const parsed = parseBundleEntities(
      bundleWith({ ...MAPPING, currentVersion: null, versions: [], draft: version(1) }),
    );
    expect(splitMappingExtras(parsed).extras).toMatchObject([
      { mapping: 'M', draft: { version: 1 } },
    ]);
  });
});

function targetIds(): BundleIds {
  const ids = Object.fromEntries(BUNDLE_ENTITY_TYPES.map((t) => [t, new Map()])) as BundleIds;
  ids.mappings.set('M', M1);
  return ids;
}

let counter = 0;
const options = { actorId: ACTOR, now: NOW, newId: () => id(0x1000 + ++counter) };

describe('WP-537 Q-526 applyMappingExtras writes drafts and test cases', () => {
  it('Q-526 REQ-SCR-011 writes the draft as the importing admin and the test cases with their keys', async () => {
    const fake = fakeDb((sql) =>
      /^select .* from "mapping_version"/.test(sql) ? [[V1, M1, 1, 'published']] : [],
    );
    const caseA = id(0x501);
    const caseB = id(0x502);
    const applied = await withTenant(fake.db, T, (tx) =>
      applyMappingExtras(
        tx,
        T,
        targetIds(),
        {
          drafts: [{ mapping: 'M', version: version(2) }],
          testCases: [
            {
              mapping: 'M',
              id: caseA,
              name: 'a',
              ctxFixture: CASE.ctxFixture,
              inputBlobKey: 'kia',
              expectedBlobKey: 'kea',
            },
            {
              mapping: 'M',
              id: caseB,
              name: 'b',
              ctxFixture: {},
              inputBlobKey: 'kib',
              expectedBlobKey: 'keb',
            },
          ],
        },
        options,
      ),
    );
    expect(applied.map((a) => `${a.table} ${a.mapping} ${a.name ?? ''}`.trim())).toEqual([
      'mapping_version M',
      'mapping_test_case M a',
      'mapping_test_case M b',
    ]);
    const inserts = fake.statements.filter((s) => /^insert into/.test(s.sql));
    expect(inserts[0]?.sql).toMatch(/^insert into "mapping_version"/);
    expect(inserts[0]?.params).toEqual(
      expect.arrayContaining([applied[0]?.entityId, T, M1, 2, 'draft', ACTOR, version(2).source]),
    );
    expect(inserts[1]?.sql).toMatch(/^insert into "mapping_test_case"/);
    expect(inserts[1]?.params).toEqual(expect.arrayContaining([caseA, T, M1, 'a', 'kia', 'kea']));
    expect(inserts[2]?.params).toEqual(expect.arrayContaining([caseB, 'b', 'kib', 'keb']));
    expect(applied[1]?.entityId).toBe(caseA);
  });

  it.each([
    [
      'a draft already in the target',
      [[V1, M1, 2, 'draft']],
      'mappings M already has a draft in this tenant',
    ],
    [
      'a version number already in the target',
      [[V1, M1, 2, 'published']],
      'mappings M draft version 2 is not above every published version in this tenant',
    ],
  ])('Q-217 point 2 refuses %s with CONFIG_INVALID', async (_, rows, message) => {
    const fake = fakeDb((sql) => (/^select .* from "mapping_version"/.test(sql) ? rows : []));
    await expect(
      withTenant(fake.db, T, (tx) =>
        applyMappingExtras(
          tx,
          T,
          targetIds(),
          { drafts: [{ mapping: 'M', version: version(2) }], testCases: [] },
          options,
        ),
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID', message });
    expect(fake.sqlOf().some((s) => /^insert/.test(s))).toBe(false);
  });

  it('Q-526 a mapping the import creates takes the id the caller chose for its test file keys', async () => {
    const fake = fakeDb(() => []);
    const chosen = id(0x777);
    const ids = targetIds();
    ids.mappings.delete('M');
    await withTenant(fake.db, T, (tx) =>
      applyConfigImport(
        tx,
        T,
        ids,
        [{ type: 'mappings', code: 'M', action: 'create', after: MAPPING }],
        { ...options, mappingIds: new Map([['M', chosen]]) },
      ),
    );
    expect(ids.mappings.get('M')).toBe(chosen);
    const insert = fake.statements.find((s) => /^insert into "mapping" /.test(s.sql));
    expect(insert?.params[0]).toBe(chosen);
  });
});
