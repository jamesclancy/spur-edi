import { CriticalityLevel, diff } from '@graphql-inspector/core';
import type { Role } from '@spur/domain';
import {
  buildSchema,
  type GraphQLField,
  type GraphQLObjectType,
  Kind,
  parse,
  print,
  visit,
} from 'graphql';
import { describe, expect, it } from 'vitest';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import {
  MOCK_EXPECTED_ORDER,
  MOCK_TEST_FILE_KEYS,
  MOCK_TEST_FILES,
  MOCK_TEST_IDS,
} from '../src/mocks/mapping-tests.ts';
import { schema } from '../src/schema/index.ts';
import { emitSdl } from '../src/sdl.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { stagingKey } from '../src/uploads.ts';
import { repoFile, run } from './helpers.ts';

/** The four fields CR-027 adds, by type. */
const CR_027_FIELDS: Record<string, string[]> = {
  MappingTestCase: ['inputDownloadUrl', 'expectedDownloadUrl'],
  MappingTestCaseResult: ['output'],
  MappingTestReport: ['warnings'],
};

const asRole = (role: Role, world = createMockWorld()) =>
  createStubContext(world, fixedClock(), { ...STUB_PRINCIPAL, role });

const ACME = STUB_PRINCIPAL.tenantId as string;
const codes = (r: { errors?: readonly { extensions: Record<string, unknown> }[] }) =>
  r.errors?.map((e) => e.extensions.code);

const CASE_URLS = `query ($id: ID!) {
  mapping(id: $id) { testCases { id name inputDownloadUrl expectedDownloadUrl } }
}`;
const TEST_MAPPING = `mutation ($id: ID!) {
  testMapping(mappingId: $id, draft: true) {
    passed failed
    cases { testCase { id } passed diff output error { code message file line column } }
    warnings { code severity message path fieldAddr }
  }
}`;

describe('AC1 CR-027 REQ-API-001 the schema gains exactly four additive fields', () => {
  it('CR-027 REQ-API-001 the committed SDL is the emitted SDL', () => {
    expect(repoFile('apps/api/schema.graphql')).toBe(emitSdl());
  });

  it('CR-027 REQ-API-001 graphql-inspector sees four non-breaking field additions', async () => {
    const current = emitSdl();
    // The schema without the CR-027 fields, as it was before this change.
    const before = print(
      visit(parse(current), {
        FieldDefinition: {
          enter(node, _key, _parent, _path, ancestors) {
            const owner = ancestors[ancestors.length - 1];
            if (owner && 'kind' in owner && owner.kind === Kind.OBJECT_TYPE_DEFINITION) {
              if (CR_027_FIELDS[owner.name.value]?.includes(node.name.value)) return null;
            }
            return undefined;
          },
        },
      }),
    );
    const changes = await diff(buildSchema(before), buildSchema(current));
    const paths = Object.entries(CR_027_FIELDS)
      .flatMap(([type, fields]) => fields.map((f) => `${type}.${f}`))
      .sort();
    const added = changes.filter((c) => c.type === 'FIELD_ADDED').map((c) => c.path);
    expect(added.sort()).toEqual(paths);
    // The only other entries describe the same new fields.
    for (const change of changes) {
      expect(['FIELD_ADDED', 'FIELD_DESCRIPTION_ADDED']).toContain(change.type);
      expect(paths).toContain(change.path);
      expect(change.criticality.level).toBe(CriticalityLevel.NonBreaking);
    }
  });

  it.each([
    ['MappingTestCase', 'inputDownloadUrl'],
    ['MappingTestCase', 'expectedDownloadUrl'],
    ['MappingTestCaseResult', 'output'],
  ])('CR-027 REQ-API-005 payload field %s.%s needs operator', (type, field) => {
    const object = schema.getType(type) as GraphQLObjectType;
    const f = object.getFields()[field] as GraphQLField<unknown, unknown>;
    expect(f.extensions?.pothosOptions).toMatchObject({ authScopes: { operator: true } });
  });
});

describe('AC2 CR-027 REQ-API-005 test case download urls', () => {
  it('CR-027 REQ-API-005 an upserted case with uploads returns both urls, presigned for 5 minutes', async () => {
    const ctx = asRole('developer');
    const inputKey = stagingKey(ACME, 'mapping_test_input', I.run[0]);
    const expectedKey = stagingKey(ACME, 'mapping_test_expected', I.run[1]);
    const upsert = await run(
      `mutation ($input: MappingTestCaseInput!) {
        upsertMappingTestCase(input: $input) {
          testCase { id inputDownloadUrl expectedDownloadUrl } errors { code }
        }
      }`,
      {
        input: {
          mappingId: I.mapping[0],
          name: 'Uploaded case',
          inputUploadKey: inputKey,
          expectedUploadKey: expectedKey,
        },
      },
      ctx,
    );
    expect(upsert.errors).toBeUndefined();
    const { testCase, errors } = upsert.data.upsertMappingTestCase;
    expect(errors).toEqual([]);
    const expires = '2026-12-21T12:05:00.000Z';
    expect(testCase.inputDownloadUrl).toBe(
      `https://payloads.mock.invalid/${inputKey}?expires=${expires}`,
    );
    expect(testCase.expectedDownloadUrl).toBe(
      `https://payloads.mock.invalid/${expectedKey}?expires=${expires}`,
    );

    // A rename without new uploads keeps both files.
    const renamed = await run(
      `mutation ($input: MappingTestCaseInput!) {
        upsertMappingTestCase(input: $input) { testCase { inputDownloadUrl } errors { code } }
      }`,
      { input: { id: testCase.id, mappingId: I.mapping[0], name: 'Renamed' } },
      ctx,
    );
    expect(renamed.data?.upsertMappingTestCase.testCase.inputDownloadUrl).toContain(inputKey);
  });

  it('CR-027 REQ-SEC-008 every url resolution writes an audit event', async () => {
    const ctx = asRole('operator');
    const result = await run(CASE_URLS, { id: MOCK_TEST_IDS.mapping }, ctx);
    expect(result.errors).toBeUndefined();
    const audits = ctx.data.auditEvents.filter((e) => e.action === 'downloadMappingTestFile');
    // Passing and failing cases have both files, the error case only its input: five urls.
    expect(audits.map((e) => [e.entityType, e.entityId, e.after])).toEqual([
      ['mapping_test_case', MOCK_TEST_IDS.passing, { file: 'input' }],
      ['mapping_test_case', MOCK_TEST_IDS.passing, { file: 'expected' }],
      ['mapping_test_case', MOCK_TEST_IDS.failing, { file: 'input' }],
      ['mapping_test_case', MOCK_TEST_IDS.failing, { file: 'expected' }],
      ['mapping_test_case', MOCK_TEST_IDS.error, { file: 'input' }],
    ]);
    expect(audits.every((e) => e.actorId === STUB_PRINCIPAL.userId)).toBe(true);
    const error = result.data?.mapping.testCases.find(
      (c: { id: string }) => c.id === MOCK_TEST_IDS.error,
    );
    expect(error.expectedDownloadUrl).toBeNull();
  });

  it('CR-027 REQ-API-005 a viewer cannot read test case download urls', async () => {
    const ctx = asRole('viewer');
    const result = await run(CASE_URLS, { id: MOCK_TEST_IDS.mapping }, ctx);
    expect(codes(result)).toEqual(Array(6).fill('FORBIDDEN'));
    // The refusal is per field: the rest of each case still resolves.
    expect(result.data?.mapping.testCases.map((c: { name: string }) => c.name)).toHaveLength(3);
    expect(ctx.data.auditEvents.some((e) => e.action === 'downloadMappingTestFile')).toBe(false);
  });

  it('CR-027 REQ-API-005 a viewer cannot read a case output', async () => {
    // `output` needs operator (checked above); a viewer cannot even run the test bench.
    const viewer = await run(TEST_MAPPING, { id: MOCK_TEST_IDS.mapping }, asRole('viewer'));
    expect(codes(viewer)).toEqual(['FORBIDDEN']);
    expect(viewer.data?.testMapping ?? null).toBeNull();
  });

  it.each([
    ['inputUploadKey', stagingKey(ACME, 'mapping_test_expected', I.run[0])],
    ['inputUploadKey', stagingKey(I.tenant[1], 'mapping_test_input', I.run[0])],
    ['expectedUploadKey', 'not-a-key'],
  ])('CR-027 REQ-SEC-001 %s %s is refused as FIELD_INVALID', async (field, key) => {
    const ctx = asRole('developer');
    const result = await run(
      `mutation ($input: MappingTestCaseInput!) {
        upsertMappingTestCase(input: $input) { testCase { id } errors { field code } }
      }`,
      { input: { mappingId: I.mapping[0], name: 'Bad key', [field]: key } },
      ctx,
    );
    expect(result.data?.upsertMappingTestCase).toEqual({
      testCase: null,
      errors: [{ field: ['input', field], code: 'FIELD_INVALID' }],
    });
  });
});

describe('AC3 CR-027 REQ-SCR-011 testMapping outputs', () => {
  it('CR-027 REQ-SCR-011 the seeded mapping returns output for passing and failing cases and null with a ScriptError for the error case', async () => {
    const result = await run(TEST_MAPPING, { id: MOCK_TEST_IDS.mapping }, asRole('developer'));
    expect(result.errors).toBeUndefined();
    const report = result.data?.testMapping;
    expect([report.passed, report.failed]).toEqual([1, 2]);
    const byId = Object.fromEntries(
      report.cases.map((c: { testCase: { id: string } }) => [c.testCase.id, c]),
    );
    expect(byId[MOCK_TEST_IDS.passing]).toMatchObject({
      passed: true,
      diff: null,
      error: null,
      output: MOCK_EXPECTED_ORDER,
    });
    const failing = byId[MOCK_TEST_IDS.failing];
    expect(failing.passed).toBe(false);
    expect(failing.diff).toEqual(expect.any(String));
    expect(failing.output).toEqual(expect.objectContaining({ header: MOCK_EXPECTED_ORDER.header }));
    expect(failing.output).not.toEqual(MOCK_EXPECTED_ORDER);
    expect(failing.error).toBeNull();
    const error = byId[MOCK_TEST_IDS.error];
    expect(error).toMatchObject({ passed: false, output: null });
    expect(error.error).toMatchObject({
      code: 'MAPPING_ERROR',
      line: expect.any(Number),
      column: expect.any(Number),
    });
  });

  it('CR-027 the seeded files are an ORDERS D96A interchange and the expected JSON tree', () => {
    const input = MOCK_TEST_FILES[MOCK_TEST_FILE_KEYS.ordersInput];
    expect(input).toMatch(/^UNA:\+\.\? '\nUNB\+/);
    expect(input).toContain("UNH+1+ORDERS:D:96A:UN'");
    const expected = MOCK_TEST_FILES[MOCK_TEST_FILE_KEYS.ordersExpected] as string;
    expect(JSON.parse(expected)).toEqual(MOCK_EXPECTED_ORDER);
  });
});

describe('AC4 CR-027 section 14 usage warnings', () => {
  it('CR-027 section 14 the seeded report carries one warning of each code with paths', async () => {
    const result = await run(TEST_MAPPING, { id: MOCK_TEST_IDS.mapping }, asRole('developer'));
    const warnings = result.data?.testMapping.warnings;
    expect(warnings.map((w: { code: string }) => w.code)).toEqual([
      'USAGE_REQUIRED_NOT_SET',
      'USAGE_NOT_USED_READ',
    ]);
    for (const w of warnings) {
      expect(w.severity).toBe('WARNING');
      expect(w.path).toEqual(expect.stringMatching(/\S/));
      expect(w.message).toEqual(expect.stringMatching(/usage: required|not-used/));
    }
  });

  it('CR-027 section 14 the second seeded report returns no warnings', async () => {
    const result = await run(TEST_MAPPING, { id: I.mapping[0] }, asRole('developer'));
    expect(result.errors).toBeUndefined();
    expect(result.data?.testMapping.warnings).toEqual([]);
  });
});
