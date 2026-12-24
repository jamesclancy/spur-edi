import { describe, expect, it } from 'vitest';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import { mockOperations } from '../src/mocks/operations.ts';
import { schema } from '../src/schema/index.ts';
import { createStubContext } from '../src/stub-context.ts';
import { run } from './helpers.ts';

const operations = mockOperations(schema);
const BUNDLE_KEY = `t/${I.tenant[0]}/uploads/config_bundle/01940000-0000-7000-8000-00000000c0de`;
const INBOUND_KEY = `t/${I.tenant[0]}/uploads/inbound/01940000-0000-7000-8000-00000000c0e1`;
const queries = operations.filter((o) => o.kind === 'query');
const mutations = operations.filter((o) => o.kind === 'mutation');
const RUN_MUTATIONS = [
  'runRoute',
  'retryArtifacts',
  'reprocessArtifacts',
  'resendArtifacts',
  'submitInbound',
  'applyConfigImport',
];

describe('every query answers from mocks', () => {
  it('WP-008-AC6 the generated suite covers every query', () => {
    expect(queries.map((q) => q.field).sort()).toEqual(
      Object.keys(schema.getQueryType()?.getFields() ?? {}).sort(),
    );
  });

  it.each(queries.map((q) => [q.field, q] as const))(
    'WP-008-AC6 query %s returns data without errors',
    async (field, op) => {
      const result = await run(op.document, op.variables);
      expect(result.errors).toBeUndefined();
      expect(result.data?.[field]).not.toBeNull();
    },
  );
});

describe('every mutation returns its payload', () => {
  it('WP-008-AC7 the generated suite covers every mutation', () => {
    expect(mutations.map((m) => m.field).sort()).toEqual(
      Object.keys(schema.getMutationType()?.getFields() ?? {}).sort(),
    );
  });

  it.each(mutations.map((m) => [m.field, m] as const))(
    'REQ-API-004 mutation %s returns its payload with valid fixture input',
    async (field, op) => {
      const result = await run(op.document, op.variables);
      expect(result.errors).toBeUndefined();
      const payload = result.data?.[field];
      expect(payload).not.toBeNull();
      if (payload && 'errors' in payload) expect(payload.errors).toEqual([]);
    },
  );

  it('WP-008-AC7 all mutations also succeed in sequence against one shared world', async () => {
    const ctx = createStubContext(createMockWorld());
    for (const op of mutations) {
      const result = await run(op.document, op.variables, ctx);
      expect(result.errors, op.field).toBeUndefined();
      expect(result.data?.[op.field]?.errors ?? [], op.field).toEqual([]);
    }
    expect(ctx.data.partners.some((p) => p.code === 'NEW')).toBe(true);
  });

  it.each(RUN_MUTATIONS)('REQ-API-009 %s returns a running Run at once', async (field) => {
    const op = mutations.find((m) => m.field === field);
    if (!op) throw new Error(`no operation for ${field}`);
    const ctx = createStubContext();
    const result = await run(op.document, op.variables, ctx);
    expect(result.data?.[field].run).toMatchObject({ status: 'RUNNING', endedAt: null });
    const polled = await run(
      'query ($id: ID!) { run(id: $id) { status } }',
      {
        id: result.data?.[field].run.id,
      },
      ctx,
    );
    expect(polled.data?.run).toEqual({ status: 'RUNNING' });
  });
});

describe('validation problems are UserErrors (REQ-API-004)', () => {
  it('REQ-API-004 upsertPartner returns UserError for empty code', async () => {
    const result = await run(
      'mutation ($input: PartnerInput!) { upsertPartner(input: $input) { partner { id } errors { field code message } } }',
      { input: { code: '', name: 'No code' } },
    );
    expect(result.errors).toBeUndefined();
    expect(result.data?.upsertPartner).toEqual({
      partner: null,
      errors: [{ field: ['input', 'code'], code: 'CONFIG_INVALID', message: 'Must not be empty' }],
    });
  });

  it.each([
    [
      'upsertChannel',
      'ChannelInput!',
      'channel { id }',
      { code: 'X', name: 'X', direction: 'IN', type: 'Bad Type', settings: {} },
      ['input', 'type'],
    ],
    [
      'upsertRoute',
      'RouteInput!',
      'route { id }',
      {
        code: 'X',
        name: 'X',
        mode: 'TRANSLATE',
        inbound: [],
        outbound: [{ channelId: I.channel[2], mergePolicy: { kind: 'x' }, seq: 0 }],
      },
      ['input', 'outbound', '0', 'mergePolicy', 'kind'],
    ],
    [
      'upsertCodeList',
      'CodeListInput!',
      'codeList { id }',
      { code: 'X', name: 'X', columns: ['a'], entries: [{ key: 'k', values: { b: '1' } }] },
      ['input', 'entries', '0', 'values', 'b'],
    ],
    [
      'saveGrammarDraft',
      'GrammarInput!',
      'grammar { id }',
      { editype: 'X12', messageType: ' ', body: {} },
      ['input', 'messageType'],
    ],
    [
      'saveMappingDraft',
      'MappingDraftInput!',
      'mapping { id }',
      {
        code: 'X',
        name: 'X',
        fromEditype: 'X12',
        fromMessageType: '850',
        toEditype: 'JSON',
        toMessageType: 'order',
        source: '',
      },
      ['input', 'source'],
    ],
    [
      'upsertTranslationRule',
      'TranslationRuleInput!',
      'translationRule { id }',
      { fromEditype: 'EDIFACT', fromMessageType: 'ORDERS', mappingId: I.mapping[0] },
      ['input', 'priority'],
    ],
  ] as const)(
    'REQ-API-004 %s returns a UserError for invalid input',
    async (field, type, sel, input, path) => {
      const result = await run(
        `mutation ($input: ${type}) { ${field}(input: $input) { ${sel} errors { field code message } } }`,
        { input },
      );
      expect(result.errors).toBeUndefined();
      expect(result.data?.[field].errors[0].field).toEqual(path);
    },
  );

  it('REQ-API-004 an unknown id is a NOT_FOUND GraphQL error', async () => {
    const result = await run('mutation ($id: ID!) { deletePartner(id: $id) { deletedId } }', {
      id: '00000000-0000-4000-8000-000000000000',
    });
    expect(result.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
  });

  it('REQ-API-004 other mutations report UserErrors for bad arguments', async () => {
    const result = await run(
      `mutation ($key: String!) {
        resetCounter(key: $key, value: -1, confirm: "no") { counter { key } errors { field } }
        discardArtifacts(ids: [], reason: " ") { affected errors { field } }
        applyConfigImport(uploadKey: "${BUNDLE_KEY}", expectedDiffHash: "stale") { run { id } errors { code } }
        exportConfig(scope: {}) { bundle { id } errors { field } }
        inviteUser(email: "not-an-email", role: VIEWER) { membership { role } errors { field } }
        createApiKey(name: "", scopes: []) { apiKey { id } errors { field } }
        submitInbound(channelId: "${I.channel[2]}", uploadKey: "${INBOUND_KEY}") { run { id } errors { field } }
        badKey: submitInbound(channelId: "${I.channel[1]}", uploadKey: "") { run { id } errors { field code } }
        importCodeListCsv(codeListId: "${I.codeList[0]}", uploadKey: "", mode: REPLACE) { errors { field } }
      }`,
      { key: `ctl:edifact:unb:${I.partner[1]}` },
    );
    expect(result.errors).toBeUndefined();
    const d = result.data;
    expect(d?.resetCounter.errors.map((e: { field: string[] }) => e.field[0])).toEqual([
      'confirm',
      'value',
    ]);
    expect(d?.discardArtifacts).toEqual({ affected: 0, errors: [{ field: ['reason'] }] });
    expect(d?.applyConfigImport).toEqual({ run: null, errors: [{ code: 'CONFLICT' }] });
    expect(d?.exportConfig.errors).toEqual([{ field: ['scope'] }]);
    expect(d?.inviteUser.errors).toEqual([{ field: ['email'] }]);
    expect(d?.createApiKey.errors).toEqual([{ field: ['name'] }, { field: ['scopes'] }]);
    expect(d?.submitInbound.errors).toEqual([{ field: ['channelId'] }]);
    expect(d?.badKey).toEqual({
      run: null,
      errors: [{ field: ['uploadKey'], code: 'FIELD_INVALID' }],
    });
    expect(d?.importCodeListCsv.errors).toEqual([{ field: ['uploadKey'] }]);
  });

  it('REQ-CON-003 createUpload rejects a file name with a path via the zod plugin', async () => {
    const result = await run(
      'mutation { createUpload(purpose: SAMPLE, filename: "../etc/passwd") { uploadKey } }',
    );
    expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
  });
});

describe('stub behaviour', () => {
  it('REQ-PRT-011 resolveTranslation scores candidates as section 12 says', async () => {
    const result = await run(
      `query ($p: ID) { resolveTranslation(input: { fromEditype: EDIFACT, fromMessageType: "ORDERS", fromPartnerId: $p }) {
        rule { id } score candidates { score } errorCode } }`,
      { p: I.partner[1] },
    );
    expect(result.data?.resolveTranslation).toEqual({
      rule: { id: I.rule[1] },
      score: 8,
      candidates: [{ score: 8 }, { score: 0 }],
      errorCode: null,
    });
    const none = await run(
      'query { resolveTranslation(input: { fromEditype: X12, fromMessageType: "810" }) { rule { id } errorCode } }',
    );
    expect(none.data?.resolveTranslation).toEqual({ rule: null, errorCode: 'NO_TRANSLATION' });
  });

  it('REQ-API-011 trace returns the whole lineage with edges', async () => {
    const result = await run(
      'query ($id: ID!) { trace(artifactId: $id) { root { id } nodes { id } edges { parentId childId } } }',
      { id: I.artifact[4] },
    );
    expect(result.data?.trace.root).toEqual({ id: I.artifact[0] });
    expect(result.data?.trace.nodes).toHaveLength(8);
    expect(result.data?.trace.edges).toContainEqual({
      parentId: I.artifact[3],
      childId: I.artifact[4],
    });
  });

  it('REQ-API-002 artifact filters match stage, status and reference prefixes', async () => {
    const result = await run(
      `query { artifacts(filter: { from: "2026-12-21T00:00:00Z", to: "2026-12-21T23:59:59Z",
        status: [ERROR, DISCARDED], businessRef: "po-47", kind: FILE, direction: IN, test: false }) {
        edges { node { status stage } } } }`,
    );
    expect(result.data?.artifacts.edges.map((e: { node: object }) => e.node)).toEqual([
      { status: 'ERROR', stage: 'RECEIVED' },
      { status: 'DISCARDED', stage: 'RECEIVED' },
    ]);
  });

  it('WP-008 fixtures cover every artifact stage and status', async () => {
    const result = await run(
      'query { artifacts(filter: { from: "2026-12-21T00:00:00Z", to: "2026-12-21T23:59:59Z" }) { edges { node { stage status } } } }',
    );
    const nodes: { stage: string; status: string }[] = result.data?.artifacts.edges.map(
      (e: { node: object }) => e.node,
    );
    expect(new Set(nodes.map((n) => n.stage)).size).toBe(5);
    expect(new Set(nodes.map((n) => n.status)).size).toBe(6);
  });

  it('REQ-API-011 stats count artifacts per bucket, to exclusive', async () => {
    const result = await run(
      'query { stats(from: "2026-12-21T08:00:00Z", to: "2026-12-21T12:00:00Z", bucket: HOUR) { totals { errors ackOverdue documents } series { at } errorsByCode { key count } } }',
    );
    expect(result.data?.stats.series).toHaveLength(4);
    expect(result.data?.stats.totals).toEqual({ errors: 1, ackOverdue: 1, documents: 4 });
    // A rejected sent file stays ok but carries ACK_REJECTED (Q-258, WP-507b): a code, not an error.
    expect(result.data?.stats.errorsByCode).toEqual([
      { key: 'PARSE_SYNTAX', count: 1 },
      { key: 'ACK_REJECTED', count: 1 },
    ]);
  });

  it('REQ-CH-004 channel secrets are never returned, only hasSecret', async () => {
    const ctx = createStubContext();
    const before = await run('query { testChannel: channels { id hasSecret } }', {}, ctx);
    expect(
      before.data?.testChannel.find((c: { id: string }) => c.id === I.channel[1]).hasSecret,
    ).toBe(false);
    const failed = await run(
      `mutation { testChannel(id: "${I.channel[1]}") { ok errorCode } }`,
      {},
      ctx,
    );
    expect(failed.data?.testChannel).toEqual({ ok: false, errorCode: 'CHANNEL_AUTH' });
  });

  it('WP-008 list filters narrow results', async () => {
    const result = await run(
      `query ($g: ID) {
        partners(filter: { search: "glo", isSelf: false, groupId: $g }) { edges { node { code } } }
        channels(direction: OUT) { code }
        grammars(editype: EDIFACT, search: "globex") { id }
        mappings(search: "orders") { code }
        translationRules(filter: { partnerId: "${I.partner[1]}", active: true, fromEditype: EDIFACT, fromMessageType: "ORDERS", mappingId: "${I.mapping[0]}" }) { id }
        counters(prefix: "ctl:x12") { value }
        runs(filter: { status: [ERROR], trigger: [SCHEDULE], routeId: "${I.route[0]}", from: "2026-12-21T00:00:00Z", to: "2026-12-21T23:00:00Z" }) { edges { node { id } } }
        auditEvents(filter: { entityType: "partner", action: "upsertPartner", actorId: "${I.user[0]}", entityId: "${I.partner[1]}", from: "2026-12-21T00:00:00Z", to: "2026-12-21T23:00:00Z" }) { edges { node { id } } }
      }`,
      { g: I.partnerGroup[0] },
    );
    expect(result.errors).toBeUndefined();
    const d = result.data;
    expect(d?.partners.edges).toEqual([{ node: { code: 'GLOBEX' } }]);
    expect(d?.channels).toEqual([{ code: 'AS2-OUT' }]);
    expect(d?.grammars).toEqual([{ id: I.grammar[1] }]);
    expect(d?.mappings).toEqual([{ code: 'ORDERS-850' }]);
    expect(d?.translationRules).toEqual([{ id: I.rule[1] }]);
    expect(d?.counters).toEqual([{ value: '4294967296' }]);
    expect(d?.runs.edges).toEqual([{ node: { id: I.run[1] } }]);
    expect(d?.auditEvents.edges).toEqual([{ node: { id: I.auditEvent[0] } }]);
  });

  it('REQ-API-004 a tie with another rule is an AMBIGUOUS_TRANSLATION UserError', async () => {
    const result = await run(
      `mutation { upsertTranslationRule(input: { fromEditype: EDIFACT, fromMessageType: "ORDERS", mappingId: "${I.mapping[0]}" }) {
        errors { code } } }`,
    );
    expect(result.data?.upsertTranslationRule.errors).toEqual([{ code: 'AMBIGUOUS_TRANSLATION' }]);
  });

  it('WP-008 publishMapping without a draft is a CONFLICT UserError', async () => {
    const ctx = createStubContext();
    const publish = `mutation { publishMapping(mappingId: "${I.mapping[0]}") { mapping { currentVersion { version } draft { id } } errors { code } } }`;
    const first = await run(publish, {}, ctx);
    expect(first.data?.publishMapping).toEqual({
      mapping: { currentVersion: { version: 2 }, draft: null },
      errors: [],
    });
    const second = await run(publish, {}, ctx);
    expect(second.data?.publishMapping.errors).toEqual([{ code: 'CONFLICT' }]);
  });

  it('WP-008 scalars reject malformed DateTime values', async () => {
    const literal = await run(
      'query { stats(from: "yesterday", to: "2026-12-21T00:00:00Z", bucket: DAY) { bucket } }',
    );
    expect(literal.errors?.[0]?.message).toMatch(/ISO 8601/);
    const variable = await run(
      'query ($from: DateTime!) { stats(from: $from, to: "2026-12-21T00:00:00Z", bucket: DAY) { bucket } }',
      { from: 'yesterday' },
    );
    expect(variable.errors?.[0]?.message).toMatch(/ISO 8601/);
  });
});
