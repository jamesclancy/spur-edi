import { ROLES, type Role } from '@spur/domain';
import type { GraphQLField, GraphQLObjectType } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { Principal } from '../src/builder.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import { mockOperations } from '../src/mocks/operations.ts';
import { schema } from '../src/schema/index.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// The section 15 matrix, written out here independently of the schema modules.
const MATRIX = {
  payloads: 'operator',
  actions: 'operator',
  editConfig: 'developer',
  editCode: 'developer',
  secrets: 'admin',
  counters: 'admin',
  // Q-225 (decided 2026-12-22): every role reads counters; only the reset is admin.
  readCounters: 'viewer',
  access: 'admin',
  bundles: 'admin',
} as const satisfies Record<string, Role>;

/** Minimum role of every Mutation field (section 15, WP-501 tool mutations). */
const MUTATION_ROLES: Record<string, Role | 'by-purpose' | 'authenticated'> = {
  upsertPartner: MATRIX.editConfig,
  deletePartner: MATRIX.editConfig,
  upsertPartnerGroup: MATRIX.editConfig,
  upsertEnvelopeProfile: MATRIX.editConfig,
  upsertChannel: MATRIX.editConfig,
  setChannelSecret: MATRIX.secrets,
  // CR-042 open point 4: admins set alert rules and their webhooks.
  setAlertRules: MATRIX.access,
  // CR-041, section 15 "Users, roles, API keys": admins set the tenant's MFA requirement.
  setTenantMfaRequired: MATRIX.access,
  // CR-094, section 15 "Turn on MCP payload access for the tenant": Admin only.
  setTenantMcpPayloadAccess: MATRIX.access,
  // CR-091, section 14 "Sign-in" screen: Admin only.
  setTenantIdentityProvider: MATRIX.access,
  setTenantIdentityProviderEnabled: MATRIX.access,
  removeTenantIdentityProvider: MATRIX.access,
  claimEmailDomain: MATRIX.access,
  verifyEmailDomain: MATRIX.access,
  setAlertRuleWebhook: MATRIX.secrets,
  // Section 15 webhook row (CR-092): admin only.
  upsertWebhookSubscription: MATRIX.access,
  setWebhookUrl: MATRIX.secrets,
  rotateWebhookSecret: MATRIX.secrets,
  deleteWebhookSubscription: MATRIX.access,
  sendTestWebhook: MATRIX.access,
  testChannel: MATRIX.editConfig,
  upsertRoute: MATRIX.editConfig,
  dryRunRoute: MATRIX.editConfig,
  upsertTranslationRule: MATRIX.editConfig,
  saveGrammarDraft: MATRIX.editCode,
  publishGrammar: MATRIX.editCode,
  parseSample: MATRIX.editCode,
  saveMappingDraft: MATRIX.editCode,
  upsertMappingTestCase: MATRIX.editCode,
  testMapping: MATRIX.editCode,
  publishMapping: MATRIX.editCode,
  upsertCodeList: MATRIX.editCode,
  importCodeListCsv: MATRIX.editCode,
  resetCounter: MATRIX.counters,
  createUpload: 'by-purpose',
  submitInbound: MATRIX.actions,
  runRoute: MATRIX.actions,
  retryArtifacts: MATRIX.actions,
  reprocessArtifacts: MATRIX.actions,
  resendArtifacts: MATRIX.actions,
  discardArtifacts: MATRIX.actions,
  exportConfig: MATRIX.bundles,
  previewConfigImport: MATRIX.bundles,
  applyConfigImport: MATRIX.bundles,
  inviteUser: MATRIX.access,
  setRole: MATRIX.access,
  createApiKey: MATRIX.access,
  revokeApiKey: MATRIX.access,
  // CR-087, section 15 "Invitations, member removal": admins remove members (WP-803).
  removeMember: MATRIX.access,
  // CR-087, section 15 "Archive and restore config items": Developer and Admin (WP-822).
  archiveConfigItem: MATRIX.editConfig,
  restoreConfigItem: MATRIX.editConfig,
  // CR-090 (WP-807): admins set and clear a member's partner scope.
  setMemberScope: MATRIX.access,
  // CR-089 (WP-804): admins invite, resend and revoke; any signed-in user accepts.
  resendInvitation: MATRIX.access,
  revokeInvitation: MATRIX.access,
  acceptInvitation: 'authenticated',
};

const PURPOSE_ROLES: Record<string, Role> = {
  inbound: 'operator',
  sample: 'developer',
  mapping_test_input: 'developer',
  mapping_test_expected: 'developer',
  code_list_csv: 'developer',
  config_bundle: 'admin',
};

type Scopes = Record<string, boolean>;
type ScopeFn = (parent: unknown, args: Record<string, unknown>) => Scopes;

// Pothos keeps field options on the GraphQL field's extensions.
const scopesOf = (thing: GraphQLField<unknown, unknown> | GraphQLObjectType) =>
  (thing.extensions as { pothosOptions?: { authScopes?: Scopes | ScopeFn } }).pothosOptions
    ?.authScopes;

const mutationType = schema.getMutationType() as GraphQLObjectType;
const queryType = schema.getQueryType() as GraphQLObjectType;

describe('REQ-API-003 schema walk: every scope equals the section 15 minimum role', () => {
  it('REQ-API-003 every Mutation field is listed with its minimum role', () => {
    expect(Object.keys(mutationType.getFields()).sort()).toEqual(
      Object.keys(MUTATION_ROLES).sort(),
    );
  });

  it.each(Object.entries(MUTATION_ROLES))('REQ-API-003 mutation %s needs %s', (name, role) => {
    const scopes = scopesOf(mutationType.getFields()[name] as GraphQLField<unknown, unknown>);
    if (role === 'by-purpose') {
      expect(typeof scopes).toBe('function');
      for (const [purpose, min] of Object.entries(PURPOSE_ROLES)) {
        expect((scopes as ScopeFn)({}, { purpose })).toEqual({ [min]: true });
      }
    } else {
      expect(scopes).toEqual({ [role]: true });
    }
  });

  it.each([
    ['Artifact', 'downloadUrl'],
    ['Artifact', 'tree'],
  ])('REQ-API-003 payload field %s.%s needs operator', (type, field) => {
    const object = schema.getType(type) as GraphQLObjectType;
    expect(scopesOf(object.getFields()[field] as GraphQLField<unknown, unknown>)).toEqual({
      [MATRIX.payloads]: true,
    });
  });

  it('REQ-CNT-002 Q-225 the counters query needs only the viewer role', () => {
    expect(scopesOf(queryType.getFields().counters as GraphQLField<unknown, unknown>)).toEqual({
      [MATRIX.readCounters]: true,
    });
  });

  it('REQ-API-003 Query and Mutation need a tenant role (viewer) on every field', () => {
    expect(scopesOf(queryType)).toEqual({ viewer: true });
    expect(scopesOf(mutationType)).toEqual({ viewer: true });
  });
});

const operations = mockOperations(schema);
const op = (field: string) => {
  const found = operations.find((o) => o.field === field);
  if (!found) throw new Error(`no mock operation for ${field}`);
  return found;
};

const asRole = (role: Role | null, tenantId: string | null = STUB_PRINCIPAL.tenantId) =>
  createStubContext(createMockWorld(), fixedClock(), { ...STUB_PRINCIPAL, tenantId, role });

/** One representative operation per row of the section 15 matrix. */
const ROWS: [string, Role, string, Record<string, unknown>][] = [
  ['view lists and metadata', 'viewer', 'query { partners { edges { node { id } } } }', {}],
  [
    'download payloads, view trees',
    MATRIX.payloads,
    'query ($id: ID!) { artifact(id: $id) { downloadUrl tree } }',
    { id: I.artifact[2] },
  ],
  [
    'retry, reprocess, resend, discard, run route',
    MATRIX.actions,
    op('retryArtifacts').document,
    op('retryArtifacts').variables,
  ],
  [
    'edit partners, channels, routes, rules',
    MATRIX.editConfig,
    op('upsertPartner').document,
    op('upsertPartner').variables,
  ],
  [
    'edit grammars, mappings, code lists; publish',
    MATRIX.editCode,
    op('publishMapping').document,
    op('publishMapping').variables,
  ],
  [
    'set channel secrets',
    MATRIX.secrets,
    op('setChannelSecret').document,
    op('setChannelSecret').variables,
  ],
  ['read counters', MATRIX.readCounters, 'query { counters { key value } }', {}],
  ['reset counters', MATRIX.counters, op('resetCounter').document, op('resetCounter').variables],
  [
    'users, roles, API keys',
    MATRIX.access,
    op('createApiKey').document,
    op('createApiKey').variables,
  ],
  [
    'apply config bundles',
    MATRIX.bundles,
    op('applyConfigImport').document,
    op('applyConfigImport').variables,
  ],
];

const RANK: Record<Role, number> = { viewer: 0, operator: 1, developer: 2, admin: 3 };

describe('REQ-API-003 the role matrix, row by row and role by role', () => {
  const cases = ROWS.flatMap(([row, min, document, variables]) =>
    ROLES.map((role) => [row, role, RANK[role] >= RANK[min], document, variables] as const),
  );

  it.each(cases)('REQ-API-003 %s as %s allowed=%s', async (_, role, allowed, document, vars) => {
    const result = await run(document, vars, asRole(role));
    if (allowed) {
      expect(result.errors).toBeUndefined();
      expect(Object.values(result.data ?? {})[0]).not.toBeNull();
    } else {
      expect(result.errors?.map((e) => e.extensions.code)).toContain('FORBIDDEN');
    }
  });

  it('REQ-API-003 operator cannot call upsertPartner', async () => {
    const result = await run(
      op('upsertPartner').document,
      op('upsertPartner').variables,
      asRole('operator'),
    );
    expect(result.data).toBeNull();
    expect(result.errors?.[0]?.extensions.code).toBe('FORBIDDEN');
  });

  it.each([
    ['inbound', 'operator', true],
    ['config_bundle', 'developer', false],
    ['config_bundle', 'admin', true],
    ['sample', 'operator', false],
  ] as const)('REQ-API-003 createUpload %s as %s allowed=%s', async (purpose, role, allowed) => {
    const result = await run(
      'mutation ($p: UploadPurpose!) { createUpload(purpose: $p, filename: "a.edi") { uploadKey } }',
      { p: purpose.toUpperCase() },
      asRole(role),
    );
    expect(result.errors === undefined).toBe(allowed);
  });
});

describe('Q-070 a caller without a chosen tenant', () => {
  const noTenant: Principal = { ...STUB_PRINCIPAL, tenantId: null, role: null };

  it('Q-070 me works before a tenant is chosen', async () => {
    const ctx = createStubContext(createMockWorld(), fixedClock(), noTenant);
    const result = await run(
      '{ me { user { id } memberships { role tenant { slug } } } }',
      {},
      ctx,
    );
    expect(result.errors).toBeUndefined();
    expect(result.data.me.memberships.length).toBeGreaterThan(0);
  });

  it('REQ-SEC-001 every other field is FORBIDDEN', async () => {
    const ctx = createStubContext(createMockWorld(), fixedClock(), noTenant);
    const result = await run('{ partners { edges { node { id } } } }', {}, ctx);
    expect(result.errors?.[0]?.extensions.code).toBe('FORBIDDEN');
  });
});
