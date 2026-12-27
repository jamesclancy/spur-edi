import type { Role } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import type { SpurContext } from '../src/builder.ts';
import { createContext } from '../src/context.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import { MOCK_TEST_FILE_KEYS, MOCK_TEST_IDS } from '../src/mocks/mapping-tests.ts';
import type { World } from '../src/records.ts';
import type { Sources } from '../src/sources/index.ts';
import { createMockSources } from '../src/sources/mock.ts';
import { fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { stagingKey } from '../src/uploads.ts';
import { run } from './helpers.ts';

// WP-536 deliverable 4 (SPEC-Q-570): the error paths, role refusals, empty and paged results and
// UserError mappings of the resolvers in src/schema that no other test reached. Each test names
// the requirement of the resolver it covers. Sources are the mock world's, with single methods
// replaced where the mock never answers that way.

const ACME = I.tenant[0] as string;
const UNKNOWN = '00000000-0000-4000-8000-000000000000';
const BUNDLE_KEY = stagingKey(ACME, 'config_bundle', '01940000-0000-7000-8000-00000000c0de');

type SourceOverrides = { [K in keyof Sources]?: Partial<Sources[K]> };

/** A context over the mock world as `role` of Acme, with some source methods replaced. */
function ctxOf(
  role: Role | null = 'admin',
  overrides: SourceOverrides = {},
  world: World = createMockWorld(),
): SpurContext {
  const principal = { ...STUB_PRINCIPAL, role };
  const clock = fixedClock();
  const sources = createMockSources(world, ACME, clock, principal.userId);
  for (const [name, methods] of Object.entries(overrides)) {
    Object.assign(sources[name as keyof Sources], methods);
  }
  return createContext({ principal, clock, sources, world });
}

const codes = (r: { errors?: readonly { extensions?: Record<string, unknown> }[] }) =>
  r.errors?.map((e) => e.extensions?.code);

describe('WP-536 mapping resolvers (REQ-SCR-011)', () => {
  const PUBLISH = `mutation ($id: ID!, $reason: String, $notes: String) {
    publishMapping(mappingId: $id, overrideReason: $reason, notes: $notes) {
      mapping { id currentVersion { version notes } draft { id } }
      errors { field code message }
    }
  }`;

  it('REQ-SCR-011 a failing case blocks publishing without an override reason', async () => {
    const result = await run(PUBLISH, { id: MOCK_TEST_IDS.mapping, reason: '  ' }, ctxOf());
    expect(result.data?.publishMapping).toEqual({
      mapping: null,
      errors: [
        {
          field: ['mappingId'],
          code: 'TESTS_FAILED',
          message: expect.stringMatching(/^2 of 3 test cases fail/),
        },
      ],
    });
  });

  it('REQ-SCR-011 section 15 a developer cannot override failing cases', async () => {
    const result = await run(
      PUBLISH,
      { id: MOCK_TEST_IDS.mapping, reason: 'Known gap' },
      ctxOf('developer'),
    );
    expect(result.data?.publishMapping.errors).toEqual([
      { field: ['overrideReason'], code: 'FORBIDDEN', message: expect.any(String) },
    ]);
  });

  it('REQ-SCR-011 an admin override publishes and records the reason and failed cases', async () => {
    const ctx = ctxOf('admin');
    const result = await run(
      PUBLISH,
      { id: MOCK_TEST_IDS.mapping, reason: ' Known gap ', notes: '  ' },
      ctx,
    );
    expect(result.data?.publishMapping).toEqual({
      mapping: {
        id: MOCK_TEST_IDS.mapping,
        currentVersion: { version: 1, notes: null },
        draft: null,
      },
      errors: [],
    });
    const audit = ctx.data.auditEvents.at(-1);
    expect(audit?.action).toBe('publishMapping');
    expect(audit?.after).toMatchObject({
      overrideReason: 'Known gap',
      failedCaseIds: [MOCK_TEST_IDS.failing, MOCK_TEST_IDS.error],
    });
  });

  it('REQ-SCR-011 SPEC-Q-250 a mapping without test cases needs the admin override', async () => {
    const world = createMockWorld();
    const mapping = world.data[ACME]?.mappings.find((m) => m.id === I.mapping[0]);
    if (mapping) mapping.testCases = [];
    const result = await run(PUBLISH, { id: I.mapping[0] }, ctxOf('developer', {}, world));
    expect(result.data?.publishMapping.errors).toEqual([
      {
        field: ['mappingId'],
        code: 'TESTS_FAILED',
        message: expect.stringMatching(/^The mapping has no test cases/),
      },
    ]);
  });

  it('REQ-SCR-011 SPEC-Q-250 a draft saved with compile errors is never published', async () => {
    const world = createMockWorld();
    const mapping = world.data[ACME]?.mappings.find((m) => m.id === I.mapping[0]);
    const draft = mapping?.versions.find((v) => v.id === mapping.draftVersionId);
    if (draft) draft.compiled = false;
    const result = await run(PUBLISH, { id: I.mapping[0] }, ctxOf('admin', {}, world));
    expect(result.data?.publishMapping.errors).toEqual([
      { field: ['mappingId'], code: 'MAPPING_ERROR', message: expect.any(String) },
    ]);
  });

  it('REQ-API-004 publishing an unknown mapping, or one the source loses, is NOT_FOUND', async () => {
    expect(codes(await run(PUBLISH, { id: UNKNOWN }, ctxOf()))).toEqual(['NOT_FOUND']);
    const gone = ctxOf('admin', { mappings: { publish: async () => null } });
    expect(codes(await run(PUBLISH, { id: I.mapping[0] }, gone))).toEqual(['NOT_FOUND']);
  });

  it('REQ-API-004 a draft that changed under the publish is a CONFLICT UserError', async () => {
    const ctx = ctxOf('admin', {
      mappings: {
        publish: async () => ({
          errors: [{ field: ['mappingId'], code: 'CONFLICT', message: 'The draft changed' }],
        }),
      },
    });
    const result = await run(PUBLISH, { id: I.mapping[0] }, ctx);
    expect(result.data?.publishMapping).toEqual({
      mapping: null,
      errors: [{ field: ['mappingId'], code: 'CONFLICT', message: 'The draft changed' }],
    });
  });

  it('REQ-API-004 testMapping of an unknown mapping is NOT_FOUND', async () => {
    const result = await run(
      'mutation ($id: ID!) { testMapping(mappingId: $id, draft: false) { passed } }',
      { id: UNKNOWN },
      ctxOf('developer'),
    );
    expect(codes(result)).toEqual(['NOT_FOUND']);
  });

  const SAVE_DRAFT = `mutation ($input: MappingDraftInput!) {
    saveMappingDraft(input: $input) { mapping { id } errors { field code message } }
  }`;
  const draftInput = {
    code: 'X',
    name: 'X',
    fromEditype: 'X12',
    fromMessageType: '850',
    toEditype: 'JSON',
    toMessageType: 'order',
    source: 'export default (doc) => doc;',
  };

  it('REQ-SCR-011 SPEC-Q-250 a draft saved with compile errors returns the mapping and its errors', async () => {
    const compileError = { field: ['input', 'source'], code: 'MAPPING_ERROR', message: 'line 1' };
    const ctx = ctxOf('developer', {
      mappings: {
        saveDraft: async () => ({
          ok: ctx.data.mappings[0] as never,
          errors: [compileError],
        }),
      },
    });
    const result = await run(SAVE_DRAFT, { input: draftInput }, ctx);
    expect(result.data?.saveMappingDraft).toEqual({
      mapping: { id: I.mapping[0] },
      errors: [compileError],
    });
  });

  it('REQ-API-004 a draft of an unknown mapping is a NOT_FOUND UserError', async () => {
    const result = await run(
      SAVE_DRAFT,
      { input: { ...draftInput, mappingId: UNKNOWN } },
      ctxOf('developer'),
    );
    expect(result.data?.saveMappingDraft).toEqual({
      mapping: null,
      errors: [{ field: ['input', 'mappingId'], code: 'NOT_FOUND', message: 'No such mapping' }],
    });
  });

  const UPSERT_CASE = `mutation ($input: MappingTestCaseInput!) {
    upsertMappingTestCase(input: $input) {
      testCase { id name inputDownloadUrl expectedDownloadUrl }
      errors { field code message }
    }
  }`;

  it('REQ-SEC-001 test case upload keys of another tenant or purpose are FIELD_INVALID', async () => {
    const other = stagingKey(I.tenant[1] as string, 'mapping_test_input', UNKNOWN);
    const result = await run(
      UPSERT_CASE,
      {
        input: {
          mappingId: I.mapping[0],
          name: 'Bad keys',
          inputUploadKey: other,
          expectedUploadKey: MOCK_TEST_FILE_KEYS.ordersInput,
        },
      },
      ctxOf('developer'),
    );
    expect(result.data?.upsertMappingTestCase.errors).toEqual([
      { field: ['input', 'inputUploadKey'], code: 'FIELD_INVALID', message: expect.any(String) },
      { field: ['input', 'expectedUploadKey'], code: 'FIELD_INVALID', message: expect.any(String) },
    ]);
  });

  it('REQ-API-004 a test case of an unknown mapping is NOT_FOUND, an unknown case a UserError', async () => {
    const ctx = ctxOf('developer');
    const noMapping = await run(UPSERT_CASE, { input: { mappingId: UNKNOWN, name: 'X' } }, ctx);
    expect(codes(noMapping)).toEqual(['NOT_FOUND']);
    const noCase = await run(
      UPSERT_CASE,
      { input: { mappingId: I.mapping[0], id: UNKNOWN, name: 'X' } },
      ctx,
    );
    expect(noCase.data?.upsertMappingTestCase).toEqual({
      testCase: null,
      errors: [{ field: ['input', 'id'], code: 'NOT_FOUND', message: 'No such test case' }],
    });
  });

  it('REQ-SCR-011 SPEC-Q-250 an expected key of null clears the expected file of a case', async () => {
    const ctx = ctxOf('developer');
    const created = await run(
      UPSERT_CASE,
      {
        input: {
          mappingId: I.mapping[0],
          name: 'With files',
          inputUploadKey: MOCK_TEST_FILE_KEYS.ordersInput,
          expectedUploadKey: MOCK_TEST_FILE_KEYS.ordersExpected,
        },
      },
      ctx,
    );
    const testCase = created.data?.upsertMappingTestCase.testCase;
    expect(testCase.expectedDownloadUrl).toContain(MOCK_TEST_FILE_KEYS.ordersExpected);
    const cleared = await run(
      UPSERT_CASE,
      {
        input: {
          mappingId: I.mapping[0],
          id: testCase.id,
          name: 'With files',
          expectedUploadKey: null,
        },
      },
      ctx,
    );
    expect(cleared.data?.upsertMappingTestCase.testCase).toMatchObject({
      id: testCase.id,
      inputDownloadUrl: expect.stringContaining(MOCK_TEST_FILE_KEYS.ordersInput),
      expectedDownloadUrl: null,
    });
  });

  it('REQ-API-005 a mapping version without a known author has no createdBy', async () => {
    const world = createMockWorld();
    const mapping = world.data[ACME]?.mappings.find((m) => m.id === I.mapping[0]);
    for (const v of mapping?.versions ?? []) v.createdById = null;
    const result = await run(
      `query ($id: ID!) { mapping(id: $id) { versions { createdBy { id } mapping { id } } } }`,
      { id: I.mapping[0] },
      ctxOf('viewer', {}, world),
    );
    expect(result.data?.mapping.versions).toEqual([
      { createdBy: null, mapping: { id: I.mapping[0] } },
      { createdBy: null, mapping: { id: I.mapping[0] } },
    ]);
  });
});

describe('WP-536 grammar, code list, channel and partner resolvers (REQ-API-004)', () => {
  it('REQ-API-004 publishGrammar of an unknown grammar is NOT_FOUND; of a published one a CONFLICT', async () => {
    const ctx = ctxOf('developer');
    const publish =
      'mutation ($id: ID!) { publishGrammar(id: $id) { grammar { id } errors { code } } }';
    expect(codes(await run(publish, { id: UNKNOWN }, ctx))).toEqual(['NOT_FOUND']);
    const shared = ctx.data.grammars.find((g) => g.status !== 'draft' || g.shared);
    const again = await run(publish, { id: shared?.id }, ctx);
    expect(again.data?.publishGrammar).toEqual({ grammar: null, errors: [{ code: 'CONFLICT' }] });
  });

  it('REQ-API-004 saveGrammarDraft over an unknown or published grammar is a UserError', async () => {
    const ctx = ctxOf('developer');
    const save = `mutation ($input: GrammarInput!) {
      saveGrammarDraft(input: $input) { grammar { id title } errors { field code } }
    }`;
    const body = { title: 'Orders', description: 'Orders grammar' };
    const unknown = await run(
      save,
      { input: { id: UNKNOWN, editype: 'X12', messageType: '850', body } },
      ctx,
    );
    expect(unknown.data?.saveGrammarDraft.errors).toEqual([
      { field: ['input', 'id'], code: 'NOT_FOUND' },
    ]);
    const badParent = await run(
      save,
      { input: { extendsId: UNKNOWN, editype: 'X12', messageType: '850', body } },
      ctx,
    );
    expect(badParent.data?.saveGrammarDraft.errors).toEqual([
      { field: ['input', 'extendsId'], code: 'NOT_FOUND' },
    ]);
    const parent = ctx.data.grammars[0]?.id;
    const saved = await run(
      save,
      { input: { extendsId: parent, editype: 'X12', messageType: '850', body } },
      ctx,
    );
    expect(saved.data?.saveGrammarDraft).toEqual({
      grammar: { id: expect.any(String), title: 'Orders' },
      errors: [],
    });
  });

  it('REQ-SEC-001 parseSample with a foreign key is BAD_USER_INPUT; of an unknown grammar NOT_FOUND', async () => {
    const ctx = ctxOf('developer');
    const parse = `mutation ($id: ID!, $key: String!) {
      parseSample(grammarId: $id, uploadKey: $key) { ok documents }
    }`;
    const foreign = stagingKey(I.tenant[1] as string, 'sample', UNKNOWN);
    expect(codes(await run(parse, { id: I.grammar[0], key: foreign }, ctx))).toEqual([
      'BAD_USER_INPUT',
    ]);
    const key = stagingKey(ACME, 'sample', UNKNOWN);
    expect(codes(await run(parse, { id: UNKNOWN, key }, ctx))).toEqual(['NOT_FOUND']);
    const parsed = await run(parse, { id: I.grammar[0], key }, ctx);
    expect(parsed.data?.parseSample).toEqual({ ok: true, documents: 1 });
  });

  it('REQ-API-004 grammars and mappings without a search list everything', async () => {
    const result = await run(
      '{ grammars(search: "") { id } mappings(search: "") { id } codeList(id: "' +
        UNKNOWN +
        '") { id } }',
      {},
      ctxOf('viewer'),
    );
    expect(result.data?.grammars.length).toBeGreaterThan(0);
    expect(result.data?.mappings.length).toBe(2);
    expect(result.data?.codeList).toBeNull();
  });

  it('REQ-API-004 importCodeListCsv with a foreign key is FIELD_INVALID; of an unknown list NOT_FOUND', async () => {
    const ctx = ctxOf('developer');
    const imp = `mutation ($id: ID!, $key: String!) {
      importCodeListCsv(codeListId: $id, uploadKey: $key, mode: MERGE) { codeList { id } errors { field code } }
    }`;
    const foreign = stagingKey(I.tenant[1] as string, 'code_list_csv', UNKNOWN);
    const refused = await run(imp, { id: I.codeList[0], key: foreign }, ctx);
    expect(refused.data?.importCodeListCsv.errors).toEqual([
      { field: ['uploadKey'], code: 'FIELD_INVALID' },
    ]);
    const key = stagingKey(ACME, 'code_list_csv', UNKNOWN);
    expect(codes(await run(imp, { id: UNKNOWN, key }, ctx))).toEqual(['NOT_FOUND']);
  });

  it('REQ-API-004 upsertCodeList refuses duplicate columns and keys, and maps source errors', async () => {
    const upsert = `mutation ($input: CodeListInput!) {
      upsertCodeList(input: $input) { codeList { id } errors { field code message } }
    }`;
    const dup = await run(
      upsert,
      {
        input: {
          code: 'UOM',
          name: 'Units',
          columns: ['label', 'label'],
          entries: [
            { key: 'EA', values: { label: 'Each' } },
            { key: 'EA', values: { label: 'Each' } },
          ],
        },
      },
      ctxOf('developer'),
    );
    expect(dup.data?.upsertCodeList.errors.map((e: { field: string[] }) => e.field)).toEqual(
      expect.arrayContaining([
        ['input', 'columns', '1'],
        ['input', 'entries', '1', 'key'],
      ]),
    );
    const refused = ctxOf('developer', {
      codeLists: {
        upsert: async () => ({
          errors: [{ field: ['input', 'code'], code: 'CONFLICT', message: 'Taken' }],
        }),
      },
    });
    const result = await run(
      upsert,
      { input: { id: I.codeList[0], code: 'UOM', name: 'Units', columns: ['label'] } },
      refused,
    );
    expect(result.data?.upsertCodeList).toEqual({
      codeList: null,
      errors: [{ field: ['input', 'code'], code: 'CONFLICT', message: 'Taken' }],
    });
  });

  it('REQ-API-004 setChannelSecret and testChannel of an unknown channel are NOT_FOUND', async () => {
    const ctx = ctxOf('admin');
    const secret = await run(
      'mutation ($id: ID!) { setChannelSecret(channelId: $id, secret: { password: "x" }) { channel { id } } }',
      { id: UNKNOWN },
      ctx,
    );
    expect(codes(secret)).toEqual(['NOT_FOUND']);
    const notObject = await run(
      'mutation ($id: ID!) { setChannelSecret(channelId: $id, secret: "x") { channel { id } errors { field } } }',
      { id: I.channel[0] },
      ctx,
    );
    expect(notObject.data?.setChannelSecret).toEqual({
      channel: null,
      errors: [{ field: ['secret'] }],
    });
    const test = await run(
      'mutation ($id: ID!) { testChannel(id: $id) { ok } }',
      { id: UNKNOWN },
      ctx,
    );
    expect(codes(test)).toEqual(['NOT_FOUND']);
  });

  it('REQ-API-004 upsertChannel maps a source refusal to a UserError', async () => {
    const ctx = ctxOf('developer', {
      channels: {
        upsert: async () => ({
          errors: [{ field: ['input', 'code'], code: 'CONFLICT', message: 'Taken' }],
        }),
      },
    });
    const result = await run(
      `mutation ($input: ChannelInput!) { upsertChannel(input: $input) { channel { id } errors { code } } }`,
      {
        input: {
          code: 'AS2-IN',
          name: 'AS2 in',
          direction: 'IN',
          type: 'as2',
          settings: {},
        },
      },
      ctx,
    );
    expect(result.data?.upsertChannel).toEqual({ channel: null, errors: [{ code: 'CONFLICT' }] });
  });

  it('REQ-API-004 partner, group and profile source refusals are UserErrors', async () => {
    const refusal = (field: string) => async () => ({
      errors: [{ field: ['input', field], code: 'CONFLICT', message: 'Taken' }],
    });
    const ctx = ctxOf('developer', {
      partners: {
        upsertPartner: refusal('code'),
        upsertPartnerGroup: refusal('code'),
        upsertEnvelopeProfile: refusal('editype'),
        deletePartner: async () => ({
          errors: [{ field: ['id'], code: 'CONFLICT', message: 'In use' }],
        }),
      },
    });
    const result = await run(
      `mutation ($p: PartnerInput!, $g: PartnerGroupInput!, $e: EnvelopeProfileInput!, $id: ID!) {
        upsertPartner(input: $p) { partner { id } errors { code } }
        upsertPartnerGroup(input: $g) { partnerGroup { id } errors { code } }
        upsertEnvelopeProfile(input: $e) { envelopeProfile { id } errors { code } }
        deletePartner(id: $id) { deletedId errors { code } }
      }`,
      {
        p: { code: 'P', name: 'P', isSelf: false },
        g: { code: 'G', name: 'G', memberIds: [I.partner[0], I.partner[0]] },
        e: { editype: 'X12', settings: { editype: 'X12' } },
        id: I.partner[1],
      },
      ctx,
    );
    const d = result.data;
    expect(d?.upsertPartner).toEqual({ partner: null, errors: [{ code: 'CONFLICT' }] });
    expect(d?.upsertPartnerGroup).toEqual({ partnerGroup: null, errors: [{ code: 'CONFLICT' }] });
    expect(d?.deletePartner).toEqual({ deletedId: null, errors: [{ code: 'CONFLICT' }] });
    expect(d?.upsertEnvelopeProfile.envelopeProfile).toBeNull();
  });

  it('REQ-API-004 a partner with a repeated identifier and an envelope profile of another editype are refused', async () => {
    const result = await run(
      `mutation ($p: PartnerInput!, $e: EnvelopeProfileInput!) {
        upsertPartner(input: $p) { partner { id } errors { field } }
        upsertEnvelopeProfile(input: $e) { envelopeProfile { id } errors { field } }
      }`,
      {
        p: {
          code: 'P',
          name: 'P',
          isSelf: false,
          identifiers: [
            { standard: 'GS1', qualifier: '14', value: '5412345000013' },
            { standard: 'GS1', qualifier: '14', value: '5412345000013' },
          ],
        },
        e: { editype: 'X12', settings: { editype: 'EDIFACT' } },
      },
      ctxOf('developer'),
    );
    expect(result.data?.upsertPartner.errors).toEqual([{ field: ['input', 'identifiers', '1'] }]);
    expect(result.data?.upsertEnvelopeProfile.errors).toContainEqual({
      field: ['input', 'settings', 'editype'],
    });
  });

  it('REQ-CON-003 WP-703 AC7 a TRADACOMS profile with an invalid field is a UserError naming it', async () => {
    const result = await run(
      `mutation ($e: EnvelopeProfileInput!) {
        upsertEnvelopeProfile(input: $e) { envelopeProfile { id } errors { field } }
      }`,
      {
        e: {
          editype: 'TRADACOMS',
          settings: { editype: 'tradacoms', receiver: { code: '5'.repeat(15) }, priority: 'AB' },
        },
      },
      ctxOf('developer'),
    );
    const payload = result.data?.upsertEnvelopeProfile;
    expect(payload.envelopeProfile).toBeNull();
    expect(payload.errors).toEqual(
      expect.arrayContaining([
        { field: ['input', 'settings', 'receiver', 'code'] },
        { field: ['input', 'settings', 'priority'] },
      ]),
    );
  });

  it('REQ-API-002 partner groups page with and without a search', async () => {
    const ctx = ctxOf('viewer');
    const all = await run(
      '{ partnerGroups(first: 1) { edges { node { id } } pageInfo { hasNextPage } } }',
      {},
      ctx,
    );
    expect(all.data?.partnerGroups.edges).toHaveLength(1);
    expect(all.data?.partnerGroups.pageInfo.hasNextPage).toBe(true);
    const none = await run(
      '{ partnerGroups(filter: { search: "no such group" }) { edges { node { id } } } }',
      {},
      ctx,
    );
    expect(none.data?.partnerGroups.edges).toEqual([]);
  });
});

describe('WP-536 run and artifact resolvers (REQ-API-009, REQ-TRK-005)', () => {
  it('REQ-API-009 bulk actions with no ids are CONFIG_INVALID UserErrors', async () => {
    const result = await run(
      `mutation {
        retryArtifacts(ids: []) { run { id } errors { field code } }
        reprocessArtifacts(ids: []) { run { id } errors { field code } }
        resendArtifacts(ids: []) { run { id } errors { field code } }
        discardArtifacts(ids: [], reason: "duplicate") { affected errors { field code } }
      }`,
      {},
      ctxOf('operator'),
    );
    const noIds = [{ field: ['ids'], code: 'CONFIG_INVALID' }];
    expect(result.data).toEqual({
      retryArtifacts: { run: null, errors: noIds },
      reprocessArtifacts: { run: null, errors: noIds },
      resendArtifacts: { run: null, errors: noIds },
      discardArtifacts: { affected: 0, errors: noIds },
    });
  });

  it('REQ-API-009 a discard reason over 1000 characters is refused', async () => {
    const result = await run(
      'mutation ($r: String!) { discardArtifacts(ids: [], reason: $r) { affected errors { field message } } }',
      { r: 'x'.repeat(1001) },
      ctxOf('operator'),
    );
    expect(result.data?.discardArtifacts).toEqual({
      affected: 0,
      errors: [{ field: ['reason'], message: 'At most 1000 characters' }],
    });
  });

  it('REQ-API-009 retry and reprocess start a run and report unknown ids by index', async () => {
    const result = await run(
      `mutation ($ids: [ID!]!) {
        retryArtifacts(ids: $ids) { run { trigger } errors { field code } }
        reprocessArtifacts(ids: $ids) { run { trigger } errors { field code } }
      }`,
      { ids: [I.artifact[0], UNKNOWN] },
      ctxOf('operator'),
    );
    for (const field of ['retryArtifacts', 'reprocessArtifacts']) {
      expect(result.data?.[field].errors).toEqual([{ field: ['ids', '1'], code: 'NOT_FOUND' }]);
      expect(result.data?.[field].run).not.toBeNull();
    }
  });

  it('REQ-API-009 resend to an unknown channel starts nothing and records no audit', async () => {
    const ctx = ctxOf('operator');
    const before = ctx.data.auditEvents.length;
    const result = await run(
      'mutation ($ids: [ID!]!, $c: ID) { resendArtifacts(ids: $ids, channelId: $c) { run { id } errors { field code } } }',
      { ids: [I.artifact[0]], c: UNKNOWN },
      ctx,
    );
    expect(result.data?.resendArtifacts).toEqual({
      run: null,
      errors: [{ field: ['channelId'], code: 'NOT_FOUND' }],
    });
    expect(ctx.data.auditEvents).toHaveLength(before);
  });

  it('REQ-API-005 a payload the store no longer has is NOT_FOUND', async () => {
    const ctx = ctxOf('operator', { runs: { downloadUrl: async () => null } });
    const result = await run(
      'query ($id: ID!) { artifact(id: $id) { downloadUrl } }',
      { id: I.artifact[0] },
      ctx,
    );
    expect(codes(result)).toEqual(['NOT_FOUND']);
  });

  const TRACE = 'query ($id: ID!) { trace(artifactId: $id) { root { id } nodes { id } } }';

  it('REQ-TRK-005 the trace of an unknown artifact is NOT_FOUND', async () => {
    expect(codes(await run(TRACE, { id: UNKNOWN }, ctxOf('viewer')))).toEqual(['NOT_FOUND']);
  });

  it('REQ-TRK-005 a trace stops at a missing parent and at a parent cycle', async () => {
    const world = createMockWorld();
    const artifacts = world.data[ACME]?.artifacts ?? [];
    const [first, second] = artifacts;
    if (!first || !second) throw new Error('fixture artifacts');
    second.parentIds = [UNKNOWN];
    const missing = await run(TRACE, { id: second.id }, ctxOf('viewer', {}, world));
    expect(missing.data?.trace.root).toEqual({ id: second.id });
    first.parentIds = [second.id];
    second.parentIds = [first.id];
    const cycle = await run(TRACE, { id: second.id }, ctxOf('viewer', {}, world));
    expect(cycle.errors).toBeUndefined();
    expect(new Set(cycle.data?.trace.nodes.map((n: { id: string }) => n.id)).size).toBe(
      cycle.data?.trace.nodes.length,
    );
  });

  it('REQ-TRK-005 a lineage larger than the node cap is cut and logged', async () => {
    const warnings: unknown[] = [];
    const ctx = ctxOf('viewer', { runs: { traceNodeCap: 2 } });
    ctx.log = {
      ...ctx.log,
      warn: (message: string, fields?: unknown) => warnings.push({ message, fields }),
    };
    const result = await run(TRACE, { id: I.artifact[0] }, ctx);
    expect(result.data?.trace.nodes).toHaveLength(2);
    expect(warnings).toEqual([{ message: 'trace truncated', fields: { nodes: 2, cap: 2 } }]);
  });

  it('REQ-API-002 an empty runs page and a run that is not mocked as running', async () => {
    const ctx = ctxOf('viewer');
    const result = await run(
      `query ($id: ID!) {
        runs(filter: { from: "2030-01-01T00:00:00Z" }) { edges { node { id } } pageInfo { hasNextPage } }
        run(id: $id) { id }
        none: run(id: "${UNKNOWN}") { id }
      }`,
      { id: I.run[0] },
      ctx,
    );
    expect(result.data).toEqual({
      runs: { edges: [], pageInfo: { hasNextPage: false } },
      run: { id: I.run[0] },
      none: null,
    });
  });
});

describe('WP-536 admin resolvers (REQ-API-008, section 15)', () => {
  const APPLY = `mutation ($key: String!) {
    applyConfigImport(uploadKey: $key, expectedDiffHash: "h") {
      run { id status } errors { field code message }
    }
  }`;

  it('REQ-API-009 applyConfigImport refuses an empty or foreign upload key', async () => {
    const ctx = ctxOf('admin');
    const empty = await run(APPLY, { key: ' ' }, ctx);
    expect(empty.data?.applyConfigImport.errors).toEqual([
      { field: ['uploadKey'], code: 'CONFIG_INVALID', message: 'Must not be empty' },
    ]);
    const foreign = stagingKey(I.tenant[1] as string, 'config_bundle', UNKNOWN);
    const refused = await run(APPLY, { key: foreign }, ctx);
    expect(refused.data?.applyConfigImport.errors).toEqual([
      { field: ['uploadKey'], code: 'FIELD_INVALID', message: expect.any(String) },
    ]);
  });

  it('REQ-API-009 SPEC-Q-217 an invalid bundle is a UserError with its own code or CONFIG_INVALID', async () => {
    for (const [answer, code] of [
      [{ invalid: 'Bad bundle' }, 'CONFIG_INVALID'],
      [{ invalid: 'Tie', code: 'AMBIGUOUS_TRANSLATION' }, 'AMBIGUOUS_TRANSLATION'],
    ] as const) {
      const ctx = ctxOf('admin', { bundles: { applyImport: async () => answer } });
      const result = await run(APPLY, { key: BUNDLE_KEY }, ctx);
      expect(result.data?.applyConfigImport).toEqual({
        run: null,
        errors: [{ field: ['uploadKey'], code, message: answer.invalid }],
      });
    }
  });

  it('WP-719 AC2 a stale apply that deleted its test files says so in the CONFLICT UserError', async () => {
    const rolledBack = 'the import was rolled back and the 2 test files it stored were deleted';
    for (const [answer, message] of [
      [{ stale: true as const }, 'The configuration changed since the preview; preview again'],
      [
        { stale: true as const, rolledBack },
        `The configuration changed since the preview; preview again; ${rolledBack}`,
      ],
    ] as const) {
      const ctx = ctxOf('admin', { bundles: { applyImport: async () => answer } });
      const result = await run(APPLY, { key: BUNDLE_KEY }, ctx);
      expect(result.data?.applyConfigImport).toEqual({
        run: null,
        errors: [{ field: ['expectedDiffHash'], code: 'CONFLICT', message }],
      });
    }
  });

  it('REQ-API-009 SPEC-Q-217 an import whose snapshot was not published returns the run and an INTERNAL UserError', async () => {
    const ctx = ctxOf('admin', {
      bundles: {
        applyImport: async () => ({ run: ctx.data.runs[0] as never, published: false }),
      },
    });
    const result = await run(APPLY, { key: BUNDLE_KEY }, ctx);
    expect(result.data?.applyConfigImport).toEqual({
      run: { id: I.run[0], status: expect.any(String) },
      errors: [{ field: ['uploadKey'], code: 'INTERNAL', message: expect.any(String) }],
    });
  });

  it('REQ-API-009 an applied and published import returns the run without errors', async () => {
    const ctx = ctxOf('admin', {
      bundles: {
        applyImport: async () => ({ run: ctx.data.runs[0] as never, published: true }),
      },
    });
    const result = await run(APPLY, { key: BUNDLE_KEY }, ctx);
    expect(result.data?.applyConfigImport).toEqual({
      run: { id: I.run[0], status: expect.any(String) },
      errors: [],
    });
  });

  it('REQ-API-009 previewConfigImport refuses an empty key; an invalid bundle keeps its reason', async () => {
    const preview =
      'mutation ($key: String!) { previewConfigImport(uploadKey: $key) { diffHash } }';
    const empty = await run(preview, { key: '' }, ctxOf('admin'));
    expect(codes(empty)).toEqual(['BAD_USER_INPUT']);
    const ctx = ctxOf('admin', {
      bundles: {
        previewImport: async () => ({ invalid: 'Tie', code: 'AMBIGUOUS_TRANSLATION' }),
      },
    });
    const tie = await run(preview, { key: BUNDLE_KEY }, ctx);
    expect(tie.errors?.[0]?.extensions).toMatchObject({
      code: 'BAD_USER_INPUT',
      reason: 'AMBIGUOUS_TRANSLATION',
    });
  });

  it('REQ-SEC-013 SPEC-Q-213 inviting an email several users have is a CONFLICT', async () => {
    const ctx = ctxOf('admin', {
      admin: { userIdsByEmail: async () => [I.user[0] as string, I.user[1] as string] },
    });
    const result = await run(
      'mutation { inviteUser(email: "a@example.invalid", role: VIEWER) { membership { role } errors { field code } } }',
      {},
      ctx,
    );
    expect(result.data?.inviteUser).toEqual({
      membership: null,
      errors: [{ field: ['email'], code: 'CONFLICT' }],
    });
  });

  it('REQ-API-004 inviting a user the source cannot find, setRole of a non-member and revoking an unknown key are NOT_FOUND', async () => {
    const ctx = ctxOf('admin', {
      admin: {
        userIdsByEmail: async () => [UNKNOWN],
        setMembership: async () => null,
      },
    });
    const invite = await run(
      'mutation { inviteUser(email: "a@example.invalid", role: VIEWER) { membership { role } } }',
      {},
      ctx,
    );
    expect(codes(invite)).toEqual(['NOT_FOUND']);
    const setRole = await run(
      `mutation { setRole(userId: "${UNKNOWN}", role: VIEWER) { membership { role } } }`,
      {},
      ctx,
    );
    expect(codes(setRole)).toEqual(['NOT_FOUND']);
    const revoke = await run(
      `mutation { revokeApiKey(id: "${UNKNOWN}") { deletedId } }`,
      {},
      ctxOf('admin'),
    );
    expect(codes(revoke)).toEqual(['NOT_FOUND']);
  });

  it('REQ-API-004 a membership whose tenant or user is gone is NOT_FOUND', async () => {
    const ctx = ctxOf('viewer', {
      identity: {
        membershipsOfUser: async (userId: string) => [
          { tenantId: UNKNOWN, userId, role: 'viewer' as const },
        ],
      },
    });
    const tenant = await run('{ me { memberships { tenant { id } } } }', {}, ctx);
    expect(codes(tenant)).toEqual(['NOT_FOUND']);
    const user = await run(
      '{ me { memberships { user { id } } } }',
      {},
      ctxOf('viewer', {
        identity: {
          membershipsOfUser: async () => [
            { tenantId: ACME, userId: UNKNOWN, role: 'viewer' as const },
          ],
        },
      }),
    );
    expect(codes(user)).toEqual(['NOT_FOUND']);
  });

  it('REQ-API-002 Q-075 audit and member cursors that do not decode are BAD_USER_INPUT', async () => {
    const ctx = ctxOf('admin');
    const cursor = Buffer.from('not-a-time:also-not-an-id').toString('base64');
    const audit = await run(
      'query ($c: String) { auditEvents(after: $c) { edges { node { id } } } }',
      { c: cursor },
      ctx,
    );
    expect(codes(audit)).toEqual(['BAD_USER_INPUT']);
    const members = await run(
      'query ($c: String) { members(after: $c) { edges { node { role } } } }',
      { c: cursor },
      ctx,
    );
    expect(codes(members)).toEqual(['BAD_USER_INPUT']);
  });
});
