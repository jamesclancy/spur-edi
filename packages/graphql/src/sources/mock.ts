import { createHash, randomBytes } from 'node:crypto';
import { type ClockLike, newId, type PresignPutMetaLike, SpurError } from '@spur/domain';
import {
  apiKeyCreatedAudit,
  apiKeyRevokedAudit,
  isScopedRole,
  keysetSlice,
  memberRemovedAudit,
  memberScopeAudit,
  membershipAudit,
  normalizeScope,
  SCOPE_ROLE_MESSAGE,
  tenantMcpPayloadAudit,
  tenantMfaAudit,
} from '../admin-helpers.ts';
import { buildBundleArchive, bundleExportedAudit, mockImportPreview } from '../bundles.ts';
import {
  channelSecretAudit,
  codeListImportAudit,
  codeListUpsertAudit,
  grammarAudit,
  mappingAudit,
  mappingImage,
  mappingTestCaseAudit,
  recordChangeAudit,
} from '../config-audit.ts';
import { emptyTenantData } from '../context.ts';
import {
  MOCK_CASE_OUTCOMES,
  MOCK_TEST_FILES,
  MOCK_USAGE_WARNINGS,
} from '../mocks/mapping-tests.ts';
import type {
  ApiKeyRec,
  AuditEventRec,
  ChannelRec,
  ConfigBundleRec,
  EnvelopeProfileRec,
  GrammarRec,
  MappingRec,
  MappingTestCaseRec,
  MappingVersionRec,
  MembershipRec,
  MockCodeListRec,
  PartnerGroupRec,
  PartnerRec,
  RouteRec,
  RuleRec,
  RunRec,
  TenantData,
  World,
} from '../records.ts';
import { defined, upsert } from '../schema/common.ts';
import type {
  AdminSource,
  BundlesSource,
  ChannelsSource,
  CodeListsSource,
  CountersSource,
  ExportScopeField,
  GrammarsSource,
  MappingsSource,
  MappingTestsSource,
  PartnersSource,
  ResolveTranslationArgs,
  RoutesSource,
  RulesSource,
  SourceResult,
  Sources,
  TranslationCandidateShape,
  TranslationResolutionShape,
  UploadsSource,
} from './index.ts';
import { mockAlertRulesSource } from './mock-alerts.ts';
import { mockArchiveSource } from './mock-archive.ts';
import { mockIdentityProvidersSource } from './mock-identity-providers.ts';
import { mockInvitationsSource } from './mock-invitations.ts';
import { mockActionsSource, mockRunsSource, mockStatsSource } from './mock-monitoring.ts';
import { mockWebhooksSource } from './mock-webhooks.ts';

const pick = <T extends { id: string }>(list: readonly T[], ids: readonly string[]) =>
  ids.map((id) => list.find((r) => r.id === id) ?? null);

/** Staged uploads of the mock world: key to its metadata (the filename is never in the key). */
export type StagedUploads = Map<string, PresignPutMetaLike>;

/** Mock presigned URLs on a reserved domain; the filename is kept as metadata only. */
export function mockUploadsSource(
  clock: ClockLike,
  staged: StagedUploads = new Map(),
): UploadsSource {
  return {
    presignPut: async (key, ttlSeconds, meta) => {
      staged.set(key, { ...meta });
      const expires = new Date(clock.now().getTime() + ttlSeconds * 1000).toISOString();
      return `https://payloads.mock.invalid/${key}?method=put&expires=${expires}`;
    },
  };
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Newest first by `at`, then `id` (the database order). */
const newestFirst = (a: AuditEventRec, b: AuditEventRec) =>
  byText(b.at, a.at) || byText(b.id, a.id);

/** Members, keys and audit of one tenant in the mock world (WP-505). */
function mockAdminSource(
  world: World,
  tenantId: string | null,
  data: () => TenantData,
  clock: ClockLike,
): AdminSource {
  const mine = () => world.memberships.filter((m) => m.tenantId === tenantId);
  const copy = (k: ApiKeyRec): ApiKeyRec => ({ ...k, scopes: [...k.scopes] });
  return {
    getApiKeys: async (ids) => pick(data().apiKeys, ids),
    members: async (first, after) =>
      keysetSlice(
        mine(),
        (a, b) => byText(a.userId, b.userId),
        first,
        after === null ? null : (m) => m.userId > after,
      ),
    async setMembership(userId, role, { requireMember, action, scope }, record) {
      if (tenantId === null) return null;
      const existing = mine().find((m) => m.userId === userId);
      if (existing === undefined && requireMember) return null;
      // CR-090: as the Postgres members repository, a scoped member stays operator or viewer.
      const scoped = scope === undefined ? existing?.scope != null : scope !== null;
      if (scoped && !isScopedRole(role)) throw new SpurError('CONFIG_INVALID', SCOPE_ROLE_MESSAGE);
      // Q-833 follow-up: as the Postgres members repository, a tenant keeps an admin.
      const admins = mine().filter((m) => m.role === 'admin');
      if (existing?.role === 'admin' && role !== 'admin' && admins.length <= 1) {
        throw new SpurError('CONFIG_INVALID', 'A tenant must keep at least one admin');
      }
      const before = existing?.role ?? null;
      const membership: MembershipRec = existing ?? { tenantId, userId, role };
      membership.role = role;
      if (scope !== undefined) membership.scope = scope === null ? null : normalizeScope(scope);
      if (existing === undefined) world.memberships.push(membership);
      await record(membershipAudit(action, userId, before, role, scope));
      return membership;
    },
    async setMemberScope(userId, scope, record) {
      const existing = mine().find((m) => m.userId === userId);
      if (existing === undefined) return null;
      if (scope !== null && !isScopedRole(existing.role)) {
        throw new SpurError('CONFIG_INVALID', SCOPE_ROLE_MESSAGE);
      }
      const before = { ...existing };
      existing.scope = scope === null ? null : normalizeScope(scope);
      await record(memberScopeAudit(before, existing));
      return existing;
    },
    async checkScope(scope) {
      const { partnerIds = [], partnerGroupIds = [] } = normalizeScope(scope);
      const has = (list: readonly { id: string }[], id: string) => list.some((r) => r.id === id);
      const groups = data().partnerGroups.filter((g) => partnerGroupIds.includes(g.id));
      const reached = new Set([
        ...partnerIds.filter((id) => has(data().partners, id)),
        ...groups.flatMap((g) => g.memberIds),
      ]);
      return {
        unknownPartnerIds: partnerIds.filter((id) => !has(data().partners, id)),
        unknownGroupIds: partnerGroupIds.filter((id) => !has(data().partnerGroups, id)),
        partners: reached.size,
      };
    },
    async removeMember(userId, record) {
      const existing = mine().find((m) => m.userId === userId);
      if (existing === undefined) return null;
      // #359: as the Postgres members repository, the last admin stays.
      const admins = mine().filter((m) => m.role === 'admin');
      if (existing.role === 'admin' && admins.length <= 1) {
        throw new SpurError('CONFIG_INVALID', 'A tenant must keep at least one admin');
      }
      world.memberships.splice(world.memberships.indexOf(existing), 1);
      await record(memberRemovedAudit(userId, existing.role));
      // WP-841: as the Postgres source, the member's live keys in this tenant are revoked.
      for (const key of data().apiKeys) {
        if (key.createdById !== userId || key.revokedAt !== null) continue;
        const before = copy(key);
        key.revokedAt = clock.now().toISOString();
        await record(apiKeyRevokedAudit(before, key));
      }
      return existing;
    },
    userIdsByEmail: async (email) =>
      world.users.filter((u) => u.email.toLowerCase() === email.toLowerCase()).map((u) => u.id),
    apiKeys: async () => [...data().apiKeys],
    async createApiKey({ name, scopes, createdById }, record) {
      const apiKey: ApiKeyRec = {
        id: newId(clock),
        name,
        scopes,
        createdById,
        lastUsedAt: null,
        revokedAt: null,
      };
      data().apiKeys.push(apiKey);
      await record(apiKeyCreatedAudit(apiKey));
      return { apiKey, secret: `spur_${randomBytes(32).toString('base64url')}` };
    },
    async revokeApiKey(id, record) {
      const key = data().apiKeys.find((k) => k.id === id);
      if (key === undefined) return null;
      if (key.revokedAt === null) {
        const before = copy(key);
        key.revokedAt = clock.now().toISOString();
        await record(apiKeyRevokedAudit(before, key));
      }
      return key;
    },
    async setTenantMfaRequired(required, record) {
      const tenant = world.tenants.find((t) => t.id === tenantId);
      if (tenant === undefined) throw new SpurError('INTERNAL', 'The tenant is not in the world');
      await record(tenantMfaAudit(tenant.id, tenant.mfaRequired === true, required));
      tenant.mfaRequired = required;
      return tenant;
    },
    async setTenantMcpPayloadAccess(enabled, record) {
      const tenant = world.tenants.find((t) => t.id === tenantId);
      if (tenant === undefined) throw new SpurError('INTERNAL', 'The tenant is not in the world');
      await record(tenantMcpPayloadAudit(tenant.id, tenant.mcpPayloadAccess === true, enabled));
      tenant.mcpPayloadAccess = enabled;
      return tenant;
    },
    auditEvents: async (f, first, after) =>
      keysetSlice(
        data().auditEvents.filter(
          (e) =>
            (f.entityType == null || e.entityType === f.entityType) &&
            (f.entityId == null || e.entityId === f.entityId) &&
            (f.actorId == null || e.actorId === f.actorId) &&
            (f.action == null || e.action === f.action) &&
            (f.from == null || e.at >= f.from) &&
            (f.to == null || e.at <= f.to),
        ),
        newestFirst,
        first,
        after === null ? null : (e) => newestFirst(e, { ...e, at: after.at, id: after.id }) > 0,
      ),
  };
}

/** Counters of one tenant in the mock world. */
function mockCountersSource(data: () => TenantData): CountersSource {
  return {
    list: async (prefix) => ({
      counters: data()
        .counters.filter((c) => c.key.startsWith(prefix))
        .map((c) => ({ ...c })),
      truncated: false,
    }),
    get: async (key) => {
      const found = data().counters.find((c) => c.key === key);
      return found === undefined ? null : { ...found };
    },
    reset: async (key, value) => {
      const found = data().counters.find((c) => c.key === key);
      if (found) found.value = value.toString();
      else data().counters.push({ key, value: value.toString() });
    },
  };
}

/**
 * Config bundles of one tenant in the mock world: a real manifest over the records' codes, no
 * stored archive, and download URLs on the reserved mock domain.
 */
function mockBundlesSource(
  world: World,
  tenantId: string | null,
  data: () => TenantData,
  clock: ClockLike,
): BundlesSource {
  const codes = (list: readonly { code: string }[]) =>
    list.map((r) => ({ code: r.code })).sort((a, b) => byText(a.code, b.code));
  return {
    list: async () => [...data().configBundles].sort((a, b) => b.version - a.version),
    async exportConfig(scope, createdById, record) {
      const d = data();
      const lists: Record<ExportScopeField, readonly { id: string }[]> = {
        partnerIds: d.partners,
        channelIds: d.channels,
        routeIds: d.routes,
        ruleIds: d.rules,
        grammarIds: d.grammars,
        mappingIds: d.mappings,
        codeListIds: d.codeLists,
      };
      const missing = (Object.keys(lists) as ExportScopeField[])
        .map((field) => ({
          field,
          ids: scope.all ? [] : scope[field].filter((id) => !lists[field].some((r) => r.id === id)),
        }))
        .filter((m) => m.ids.length > 0);
      if (missing.length > 0) return { missing };
      const keep = <T extends { id: string }>(field: ExportScopeField, list: readonly T[]) =>
        scope.all ? list : list.filter((r) => scope[field].includes(r.id));
      const id = newId(clock);
      const createdAt = clock.now().toISOString();
      const { manifest } = buildBundleArchive(
        {
          partners: codes(keep('partnerIds', d.partners)),
          partnerGroups: scope.all ? codes(d.partnerGroups) : [],
          envelopeProfiles: [],
          channels: codes(keep('channelIds', d.channels)),
          routes: codes(keep('routeIds', d.routes)),
          rules: keep('ruleIds', d.rules).map((r) => ({ code: r.id })),
          grammars: keep('grammarIds', d.grammars).map((g) => ({
            code: `${g.editype}/${g.messageType}/${g.version}`,
          })),
          mappings: codes(keep('mappingIds', d.mappings)),
          codeLists: codes(keep('codeListIds', d.codeLists)),
        },
        {
          bundleId: id,
          sourceTenant: world.tenants.find((t) => t.id === tenantId)?.slug ?? '',
          sourceEnv: 'local',
          exportedAt: createdAt,
          scope: scope.all ? 'all' : 'selected',
        },
      );
      const bundle: ConfigBundleRec = {
        id,
        version: Math.max(0, ...d.configBundles.map((b) => b.version)) + 1,
        manifest,
        sourceEnv: 'local',
        createdById,
        createdAt,
      };
      d.configBundles.push(bundle);
      await record(bundleExportedAudit(bundle));
      return { bundle };
    },
    downloadUrl: async (bundle, ttlSeconds) => {
      const expires = new Date(clock.now().getTime() + ttlSeconds * 1000).toISOString();
      return `https://payloads.mock.invalid/t/${tenantId}/bundles/${bundle.id}.zip?expires=${expires}`;
    },
    previewImport: async (uploadKey) => mockImportPreview(uploadKey),
    async applyImport(uploadKey, expectedDiffHash) {
      if (mockImportPreview(uploadKey).diffHash !== expectedDiffHash) return { stale: true };
      const run: RunRec = {
        id: newId(clock),
        trigger: 'manual',
        status: 'running',
        routeId: null,
        startedAt: clock.now().toISOString(),
        endedAt: null,
        counts: { pending: 0, ok: 0, error: 0 },
      };
      data().runs.unshift(run);
      return { run, published: true };
    },
  };
}

/** A seeded JSON file as a tree; null for any other key. */
function fixtureTree(key: string | undefined): unknown {
  const text = key === undefined ? undefined : MOCK_TEST_FILES[key];
  if (text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The mock test bench (CR-027): URLs in the `presign` format, the seeded outcome of each seeded
 * case, and any other case passing with its expected fixture tree (or null) as output.
 */
export function mockMappingTestsSource(clock: ClockLike): MappingTestsSource {
  return {
    fileUrl: async (key, ttlSeconds) => {
      const expires = new Date(clock.now().getTime() + ttlSeconds * 1000).toISOString();
      return `https://payloads.mock.invalid/${key}?expires=${expires}`;
    },
    run: async (mapping) => ({
      cases: mapping.testCases.map((testCase) => ({
        testCase,
        ...(MOCK_CASE_OUTCOMES[testCase.id] ?? {
          passed: true,
          diff: null,
          error: null,
          output: fixtureTree(testCase.expectedKey),
        }),
      })),
      warnings: [...(MOCK_USAGE_WARNINGS[mapping.id] ?? [])],
    }),
  };
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** The mapping SDK version mock drafts record. */
const MOCK_SDK_VERSION = '0.0.0';

/**
 * Grammars of the mock world: drafts save without the grammar JSON Schema check, which the API
 * server's source runs (packages/graphql does not depend on @spur/grammar), and `parseSample`
 * returns a stand-in tree.
 */
function mockGrammarsSource(data: () => TenantData, clock: ClockLike): GrammarsSource {
  const find = (id: string) => data().grammars.find((g) => g.id === id) ?? null;
  const conflict = (field: string[], message: string): SourceResult<GrammarRec> => ({
    errors: [{ field, code: 'CONFLICT', message }],
  });
  return {
    getGrammars: async (ids) => pick(data().grammars, ids),
    list: async ({ editype, search }) =>
      data().grammars.filter(
        (g) =>
          (editype === undefined || g.editype === editype) &&
          (!search ||
            `${g.messageType} ${g.title ?? ''}`.toLowerCase().includes(search.toLowerCase())),
      ),
    async saveDraft(input, record) {
      const existing = input.id === undefined ? null : find(input.id);
      if (input.id !== undefined && existing === null) {
        return {
          errors: [{ field: ['input', 'id'], code: 'NOT_FOUND', message: 'No such grammar' }],
        };
      }
      if (existing !== null && (existing.status !== 'draft' || existing.shared)) {
        return conflict(['input', 'id'], 'A published grammar is never edited; save a new draft');
      }
      if (input.extendsId !== undefined && find(input.extendsId) === null) {
        return {
          errors: [
            { field: ['input', 'extendsId'], code: 'NOT_FOUND', message: 'No such grammar' },
          ],
        };
      }
      const same = data().grammars.filter(
        (g) => g.editype === input.editype && g.messageType === input.messageType,
      );
      const grammar: GrammarRec = {
        title: typeof input.body.title === 'string' ? input.body.title : null,
        description: typeof input.body.description === 'string' ? input.body.description : null,
        id: existing?.id ?? newId(clock),
        editype: input.editype,
        messageType: input.messageType,
        version: existing?.version ?? Math.max(0, ...same.map((g) => g.version)) + 1,
        status: 'draft',
        shared: false,
        extendsId: input.extendsId ?? null,
        body: input.body,
        checksum: sha256(JSON.stringify(input.body)),
      };
      const list = data().grammars;
      if (existing === null) list.push(grammar);
      else list[list.indexOf(existing)] = grammar;
      await record(grammarAudit('saveGrammarDraft', existing, grammar));
      return { ok: grammar };
    },
    async publish(id, record) {
      const grammar = find(id);
      if (grammar === null) return null;
      if (grammar.status !== 'draft' || grammar.shared) {
        return conflict(['id'], 'Only a draft can be published');
      }
      const before = { ...grammar };
      grammar.status = 'published';
      await record(grammarAudit('publishGrammar', before, grammar));
      return { ok: grammar };
    },
    parseSample: async (grammarId) => {
      const grammar = find(grammarId);
      if (grammar === null) return null;
      return {
        ok: true,
        documents: 1,
        tree: { messageType: grammar.messageType, segments: [] },
        issues: [],
      };
    },
  };
}

/** Mappings of the mock world: drafts save without compiling (the API server compiles). */
function mockMappingsSource(
  data: () => TenantData,
  clock: ClockLike,
  userId: () => string | null,
): MappingsSource {
  const find = (id: string) => data().mappings.find((m) => m.id === id) ?? null;
  const draftOf = (m: MappingRec) => m.versions.find((v) => v.id === m.draftVersionId) ?? null;
  return {
    getMappings: async (ids) => pick(data().mappings, ids),
    getMappingVersions: async (ids) =>
      pick(
        data().mappings.flatMap((m) => m.versions),
        ids,
      ),
    list: async (search) =>
      data().mappings.filter(
        (m) => !search || `${m.code} ${m.name}`.toLowerCase().includes(search.toLowerCase()),
      ),
    async saveDraft({ mappingId, source, ...rest }, record) {
      const existing = mappingId === undefined ? null : find(mappingId);
      if (mappingId !== undefined && existing === null) {
        return {
          errors: [
            { field: ['input', 'mappingId'], code: 'NOT_FOUND', message: 'No such mapping' },
          ],
        };
      }
      const before = existing && mappingImage(existing, draftOf(existing));
      const mapping: MappingRec = existing ?? {
        ...rest,
        id: newId(clock),
        currentVersionId: null,
        draftVersionId: null,
        versions: [],
        testCases: [],
      };
      Object.assign(mapping, rest);
      const draft: MappingVersionRec = {
        id: mapping.draftVersionId ?? newId(clock),
        mappingId: mapping.id,
        version:
          Math.max(0, ...mapping.versions.map((x) => x.version)) + (mapping.draftVersionId ? 0 : 1),
        status: 'draft',
        source,
        sdkVersion: MOCK_SDK_VERSION,
        sourceHash: sha256(source),
        notes: null,
        createdById: userId(),
        createdAt: clock.now().toISOString(),
      };
      const at = mapping.versions.findIndex((x) => x.id === draft.id);
      if (at === -1) mapping.versions.push(draft);
      else mapping.versions[at] = draft;
      mapping.draftVersionId = draft.id;
      if (existing === null) data().mappings.push(mapping);
      await record(
        mappingAudit('saveMappingDraft', mapping.id, before, mappingImage(mapping, draft)),
      );
      return { ok: mapping };
    },
    async upsertTestCase(input, record) {
      const mapping = find(input.mappingId);
      if (mapping === null) return null;
      const existing =
        input.id === undefined ? null : (mapping.testCases.find((c) => c.id === input.id) ?? null);
      if (input.id !== undefined && existing === null) {
        return {
          errors: [{ field: ['input', 'id'], code: 'NOT_FOUND', message: 'No such test case' }],
        };
      }
      // An update without a new upload keeps the case's file (CR-027 mock source).
      const inputKey = input.inputKey ?? existing?.inputKey;
      // SPEC-Q-250: an explicit null clears the expected file.
      const expectedKey =
        input.expectedKey === null ? undefined : (input.expectedKey ?? existing?.expectedKey);
      const testCase: MappingTestCaseRec = {
        id: existing?.id ?? newId(clock),
        name: input.name,
        ctxFixture: input.ctxFixture ?? existing?.ctxFixture ?? {},
        ...(inputKey === undefined ? {} : { inputKey }),
        ...(expectedKey === undefined ? {} : { expectedKey }),
      };
      if (existing === null) mapping.testCases.push(testCase);
      else mapping.testCases[mapping.testCases.indexOf(existing)] = testCase;
      await record(mappingTestCaseAudit(mapping.id, existing, testCase));
      return { ok: testCase };
    },
    async publish(mappingId, { draftVersionId, notes, override }, record) {
      const mapping = find(mappingId);
      if (mapping === null) return null;
      const draft = draftOf(mapping);
      if (draft === null || draft.id !== draftVersionId) {
        return {
          errors: [
            {
              field: ['mappingId'],
              code: 'CONFLICT',
              message: 'The draft changed; test and publish again',
            },
          ],
        };
      }
      const before = mappingImage(mapping, draft);
      draft.status = 'published';
      draft.notes = notes;
      mapping.currentVersionId = draft.id;
      mapping.draftVersionId = null;
      await record(
        mappingAudit(
          'publishMapping',
          mapping.id,
          before,
          mappingImage(
            mapping,
            draft,
            override === null
              ? {}
              : { overrideReason: override.reason, failedCaseIds: override.failedCaseIds },
          ),
        ),
      );
      return { ok: mapping };
    },
  };
}

const missing = (field: string[], what: string) => ({
  errors: [{ field, code: 'NOT_FOUND', message: `No such ${what}` }],
});

/** Partners, groups and envelope profiles of the mock world; ids are checked, codes are not. */
function mockPartnersSource(data: () => TenantData, clock: ClockLike): PartnersSource {
  const find = <T extends { id: string }>(list: readonly T[], id: string | undefined) =>
    list.find((r) => r.id === id) ?? null;
  const found = (r: { code: string; name: string }, search: string | null | undefined) =>
    !search || `${r.code} ${r.name}`.toLowerCase().includes(search.toLowerCase());
  return {
    getPartners: async (ids) => pick(data().partners, ids),
    getPartnerGroups: async (ids) => pick(data().partnerGroups, ids),
    getEnvelopeProfiles: async (ids) => pick(data().envelopeProfiles, ids),
    groupsOfPartners: async (ids) =>
      ids.map((id) => data().partnerGroups.filter((g) => g.memberIds.includes(id))),
    envelopeProfilesOfPartners: async (ids) =>
      ids.map((id) => data().envelopeProfiles.filter((e) => e.partnerId === id)),
    listPartners: async (f, { offset, limit }) => {
      const only = f.partnerIds === undefined ? null : new Set(f.partnerIds);
      const members =
        f.groupId == null
          ? null
          : (find(data().partnerGroups, f.groupId ?? undefined)?.memberIds ?? []);
      return data()
        .partners.filter(
          (p) =>
            found(p, f.search) &&
            (f.active == null || p.active === f.active) &&
            (f.isSelf == null || p.isSelf === f.isSelf) &&
            (members === null || members.includes(p.id)) &&
            (only === null || only.has(p.id)) &&
            (f.includeArchived === true || p.archivedAt == null),
        )
        .slice(offset, offset + limit);
    },
    listPartnerGroups: async (search, { offset, limit }, includeArchived = false) =>
      data()
        .partnerGroups.filter((g) => found(g, search) && (includeArchived || g.archivedAt == null))
        .sort((a, b) => byText(a.code, b.code))
        .slice(offset, offset + limit),
    async upsertPartner({ id, identifiers, ...rest }, record) {
      const existing = find(data().partners, id);
      if (id !== undefined && existing === null) return missing(['input', 'id'], 'partner');
      const partner: PartnerRec = {
        isSelf: false,
        active: true,
        ackSlaMinutes: null,
        attributes: {},
        identifiers: [],
        ...existing,
        ...defined(rest),
        id: existing?.id ?? newId(clock),
      };
      if (identifiers) partner.identifiers = identifiers.map((i) => ({ ...i, id: newId(clock) }));
      upsert(data().partners, partner);
      await record(recordChangeAudit('upsertPartner', 'partner', existing, partner));
      return { ok: partner };
    },
    async deletePartner(id, record) {
      const partner = find(data().partners, id);
      if (partner === null) return null;
      data().partners.splice(data().partners.indexOf(partner), 1);
      await record(recordChangeAudit('deletePartner', 'partner', partner, null));
      return { ok: partner };
    },
    async upsertPartnerGroup({ id, ...rest }, record) {
      const existing = find(data().partnerGroups, id);
      if (id !== undefined && existing === null) return missing(['input', 'id'], 'partner group');
      const at = rest.memberIds.findIndex((m) => find(data().partners, m) === null);
      if (at !== -1) return missing(['input', 'memberIds', String(at)], 'partner');
      const group: PartnerGroupRec = { ...rest, id: existing?.id ?? newId(clock) };
      upsert(data().partnerGroups, group);
      await record(recordChangeAudit('upsertPartnerGroup', 'partner_group', existing, group));
      return { ok: group };
    },
    async upsertEnvelopeProfile({ id, partnerId, ...rest }, record) {
      const existing = find(data().envelopeProfiles, id);
      if (id !== undefined && existing === null) {
        return missing(['input', 'id'], 'envelope profile');
      }
      if (partnerId != null && find(data().partners, partnerId) === null) {
        return missing(['input', 'partnerId'], 'partner');
      }
      const profile: EnvelopeProfileRec = {
        ...rest,
        partnerId: partnerId === undefined ? (existing?.partnerId ?? null) : partnerId,
        id: existing?.id ?? newId(clock),
      };
      upsert(data().envelopeProfiles, profile);
      await record(
        recordChangeAudit('upsertEnvelopeProfile', 'envelope_profile', existing, profile),
      );
      return { ok: profile };
    },
  };
}

/** Channels of the mock world: settings of any type save, and a test needs only a secret. */
function mockChannelsSource(data: () => TenantData, clock: ClockLike): ChannelsSource {
  const find = (id: string | undefined) => data().channels.find((c) => c.id === id) ?? null;
  return {
    getChannels: async (ids) => pick(data().channels, ids),
    list: async (direction) =>
      data().channels.filter((c) => direction === null || c.direction === direction),
    async upsert({ id, ...rest }, record) {
      const existing = find(id);
      if (id !== undefined && existing === null) return missing(['input', 'id'], 'channel');
      const channel: ChannelRec = {
        hasSecret: false,
        scheduleCron: null,
        timezone: null,
        filenameTemplate: null,
        archive: false,
        active: true,
        lastSuccessAt: null,
        ...existing,
        ...defined(rest),
        id: existing?.id ?? newId(clock),
      };
      upsert(data().channels, channel);
      await record(recordChangeAudit('upsertChannel', 'channel', existing, channel));
      return { ok: channel };
    },
    async setSecret(id, _secret, record) {
      const channel = find(id);
      if (channel === null) return null;
      // The mock keeps only the flag; the value is dropped.
      const ref = `mock/${id}`;
      await record(channelSecretAudit(id, channel.hasSecret ? ref : null, ref));
      channel.hasSecret = true;
      return { ok: channel };
    },
    async test(id) {
      const channel = find(id);
      if (channel === null) return null;
      return channel.hasSecret
        ? { ok: true, latencyMs: 42, errorCode: null, message: null }
        : { ok: false, latencyMs: null, errorCode: 'CHANNEL_AUTH', message: 'No secret is set' };
    },
    egressAddresses: () => ['203.0.113.10', '203.0.113.11'],
  };
}

/** Routes of the mock world: referenced channels are checked, codes are not. */
function mockRoutesSource(data: () => TenantData, clock: ClockLike): RoutesSource {
  return {
    getRoutes: async (ids) => pick(data().routes, ids),
    list: async () => [...data().routes],
    async upsert({ id, inbound, outbound, ...rest }, record) {
      const existing = data().routes.find((r) => r.id === id) ?? null;
      if (id !== undefined && existing === null) return missing(['input', 'id'], 'route');
      const legs = [
        ...inbound.map((l, i) => ['inbound', i, l.channelId] as const),
        ...outbound.map((l, i) => ['outbound', i, l.channelId] as const),
      ];
      for (const [side, at, channelId] of legs) {
        if (!data().channels.some((c) => c.id === channelId)) {
          return missing(['input', side, String(at), 'channelId'], 'channel');
        }
      }
      const route: RouteRec = {
        active: true,
        settings: {},
        ...existing,
        ...defined(rest),
        id: existing?.id ?? newId(clock),
        inbound: inbound.map((leg) => ({ ...leg, id: newId(clock) })),
        outbound: outbound.map((leg) => ({ ...leg, id: newId(clock) })),
      };
      upsert(data().routes, route);
      await record(recordChangeAudit('upsertRoute', 'route', existing, route));
      return { ok: route };
    },
    // The canned answer `pnpm api:mock` serves: one output per outbound leg (WP-504c AC7).
    async dryRun(routeId) {
      const route = data().routes.find((r) => r.id === routeId);
      if (route === undefined) return missing(['routeId'], 'route');
      const outputs = route.outbound.map((leg) => ({
        editype: leg.editype ?? 'edifact',
        messageType: leg.messageType,
        toPartnerId: leg.toPartnerId,
        channelId: leg.channelId,
        filename: `${route.code}-dry-run.edi`,
        preview: null,
      }));
      return { ok: { ok: true, documents: 1, outputs, issues: [], error: null } };
    },
  };
}

/** The filters that decide when a rule fires; equal filters and priority tie. */
const RULE_KEYS = [
  'fromEditype',
  'fromMessageType',
  'alt',
  'fromPartnerId',
  'toPartnerId',
  'fromGroupId',
  'toGroupId',
] as const;

/** Section 12 specificity score: 8 sender, 4 receiver, 2 sender group, 1 receiver group. */
export function mockResolveTranslation(
  data: TenantData,
  input: ResolveTranslationArgs,
): TranslationResolutionShape {
  const inGroup = (groupId: string, partnerId: string | null | undefined) =>
    partnerId != null &&
    (data.partnerGroups.find((g) => g.id === groupId)?.memberIds.includes(partnerId) ?? false);
  const candidates: TranslationCandidateShape[] = [];
  for (const rule of data.rules) {
    if (!rule.active || rule.fromEditype !== input.fromEditype) continue;
    if (rule.fromMessageType !== input.fromMessageType || rule.alt !== (input.alt ?? '')) continue;
    if (rule.fromPartnerId !== null && rule.fromPartnerId !== input.fromPartnerId) continue;
    if (rule.toPartnerId !== null && rule.toPartnerId !== input.toPartnerId) continue;
    if (rule.fromGroupId !== null && !inGroup(rule.fromGroupId, input.fromPartnerId)) continue;
    if (rule.toGroupId !== null && !inGroup(rule.toGroupId, input.toPartnerId)) continue;
    const score =
      (rule.fromPartnerId ? 8 : 0) +
      (rule.toPartnerId ? 4 : 0) +
      (rule.fromGroupId ? 2 : 0) +
      (rule.toGroupId ? 1 : 0);
    candidates.push({ rule, score });
  }
  candidates.sort((a, b) => b.score - a.score || b.rule.priority - a.rule.priority);
  const best = candidates[0];
  return best
    ? { rule: best.rule, score: best.score, candidates, errorCode: null }
    : { rule: null, score: null, candidates, errorCode: 'NO_TRANSLATION' };
}

/** Rules of the mock world: a tie is two active rules with the same filters and priority. */
function mockRulesSource(data: () => TenantData, clock: ClockLike): RulesSource {
  return {
    getRules: async (ids) => pick(data().rules, ids),
    list: async (f) =>
      data().rules.filter(
        (r) =>
          (f.fromEditype == null || r.fromEditype === f.fromEditype) &&
          (f.fromMessageType == null || r.fromMessageType === f.fromMessageType) &&
          (f.mappingId == null || r.mappingId === f.mappingId) &&
          (f.partnerId == null || [r.fromPartnerId, r.toPartnerId].includes(f.partnerId)) &&
          (f.active == null || r.active === f.active),
      ),
    async upsert({ id, ...rest }, record) {
      const existing = data().rules.find((r) => r.id === id) ?? null;
      if (id !== undefined && existing === null) {
        return missing(['input', 'id'], 'translation rule');
      }
      if (!data().mappings.some((m) => m.id === rest.mappingId)) {
        return missing(['input', 'mappingId'], 'mapping');
      }
      const rule: RuleRec = {
        alt: '',
        fromPartnerId: null,
        fromGroupId: null,
        toPartnerId: null,
        toGroupId: null,
        pinnedVersionId: null,
        priority: 0,
        active: true,
        ...existing,
        ...defined(rest),
        id: existing?.id ?? newId(clock),
      };
      const tie = data().rules.find(
        (r) =>
          r.id !== rule.id &&
          r.active &&
          rule.active &&
          r.priority === rule.priority &&
          RULE_KEYS.every((k) => r[k] === rule[k]),
      );
      if (tie) {
        return {
          errors: [
            {
              field: ['input', 'priority'],
              code: 'AMBIGUOUS_TRANSLATION',
              message: `Rule ${tie.id} matches the same inputs with the same priority`,
            },
          ],
        };
      }
      upsert(data().rules, rule);
      await record(recordChangeAudit('upsertTranslationRule', 'translation_rule', existing, rule));
      return { ok: rule };
    },
    resolve: async (input) => mockResolveTranslation(data(), input),
  };
}

/** Code lists of the mock world; a CSV import only marks the list changed. */
function mockCodeListsSource(data: () => TenantData, clock: ClockLike): CodeListsSource {
  const find = (id: string) => data().codeLists.find((l) => l.id === id) ?? null;
  return {
    getCodeLists: async (ids) => pick(data().codeLists, ids),
    list: async () => [...data().codeLists],
    entriesOfLists: async (listIds, search) => {
      const s = search?.toLowerCase();
      return listIds.map((listId) =>
        (find(listId)?.entries ?? []).filter(
          (e) => !s || `${e.key} ${JSON.stringify(e.values)}`.toLowerCase().includes(s),
        ),
      );
    },
    async upsert({ id, entries, ...rest }, record) {
      const existing = id === undefined ? null : find(id);
      if (id !== undefined && existing === null) {
        return {
          errors: [{ field: ['input', 'id'], code: 'NOT_FOUND', message: 'No such code list' }],
        };
      }
      const list: MockCodeListRec = {
        entries: existing?.entries ?? [],
        ...rest,
        id: existing?.id ?? newId(clock),
        updatedAt: clock.now().toISOString(),
      };
      if (entries) list.entries = entries;
      const lists = data().codeLists;
      if (existing === null) lists.push(list);
      else lists[lists.indexOf(existing)] = list;
      await record(
        codeListUpsertAudit(existing && { list: existing, entries: existing.entries }, {
          list,
          entries: list.entries,
        }),
      );
      return { ok: list };
    },
    async importCsv(listId, uploadKey, mode, record) {
      const list = find(listId);
      if (list === null) return null;
      list.updatedAt = clock.now().toISOString();
      const count = list.entries.length;
      await record(
        codeListImportAudit(list, mode, uploadKey, { before: count, after: count, rows: 0 }),
      );
      return { ok: list };
    },
  };
}

/**
 * Every area of the seam over the WP-008 mock world (`pnpm api:mock`, unit tests), bound to one
 * tenant: tenant areas read that tenant's records live, so mutations show up at once. With no
 * tenant (before one is chosen, Q-070) tenant areas see no records.
 */
export function createMockSources(
  world: World,
  tenantId: string | null,
  clock: ClockLike,
  /** The caller, recorded as a mock draft's author. */
  userId: string | null = null,
): Sources {
  const empty = emptyTenantData();
  const data = (): TenantData => (tenantId === null ? empty : (world.data[tenantId] ?? empty));
  return {
    identity: {
      getUsers: async (ids) => pick(world.users, ids),
      getTenants: async (ids) => pick(world.tenants, ids),
      membershipsOfUser: async (userId) => world.memberships.filter((m) => m.userId === userId),
      mfaRequired: async (id) => world.tenants.find((t) => t.id === id)?.mfaRequired === true,
      mcpPayloadAccess: async (id) =>
        world.tenants.find((t) => t.id === id)?.mcpPayloadAccess === true,
    },
    partners: mockPartnersSource(data, clock),
    channels: mockChannelsSource(data, clock),
    routes: mockRoutesSource(data, clock),
    rules: mockRulesSource(data, clock),
    grammars: mockGrammarsSource(data, clock),
    mappings: mockMappingsSource(data, clock, () => userId),
    mappingTests: mockMappingTestsSource(clock),
    codeLists: mockCodeListsSource(data, clock),
    counters: mockCountersSource(data),
    runs: mockRunsSource(data, clock),
    actions: mockActionsSource(data, clock),
    stats: mockStatsSource(data),
    admin: mockAdminSource(world, tenantId, data, clock),
    invitations: mockInvitationsSource(world, tenantId, clock),
    identityProviders: mockIdentityProvidersSource(world, tenantId),
    bundles: mockBundlesSource(world, tenantId, data, clock),
    uploads: mockUploadsSource(clock),
    alerts: mockAlertRulesSource(data, tenantId, clock),
    webhooks: mockWebhooksSource(data, tenantId, clock),
    archive: mockArchiveSource(data, clock),
  };
}
