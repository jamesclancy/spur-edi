import { createHash, randomBytes } from 'node:crypto';
import { type ClockLike, newId, type PresignPutMetaLike } from '@spur/domain';
import {
  apiKeyCreatedAudit,
  apiKeyRevokedAudit,
  keysetSlice,
  membershipAudit,
} from '../admin-helpers.ts';
import { buildBundleArchive, bundleExportedAudit, mockImportPreview } from '../bundles.ts';
import {
  codeListImportAudit,
  codeListUpsertAudit,
  grammarAudit,
  mappingAudit,
  mappingImage,
  mappingTestCaseAudit,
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
  ConfigBundleRec,
  GrammarRec,
  MappingRec,
  MappingTestCaseRec,
  MappingVersionRec,
  MockCodeListRec,
  RunRec,
  TenantData,
  World,
} from '../records.ts';
import type {
  AdminSource,
  BundlesSource,
  CodeListsSource,
  CountersSource,
  ExportScopeField,
  GrammarsSource,
  MappingsSource,
  MappingTestsSource,
  SourceResult,
  Sources,
  UploadsSource,
} from './index.ts';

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
    async setMembership(userId, role, { requireMember, action }, record) {
      if (tenantId === null) return null;
      const existing = mine().find((m) => m.userId === userId);
      if (existing === undefined && requireMember) return null;
      const before = existing?.role ?? null;
      const membership = existing ?? { tenantId, userId, role };
      membership.role = role;
      if (existing === undefined) world.memberships.push(membership);
      await record(membershipAudit(action, userId, before, role));
      return membership;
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
  const groupsOf = (partnerId: string) =>
    data().partnerGroups.filter((g) => g.memberIds.includes(partnerId));
  return {
    identity: {
      getUsers: async (ids) => pick(world.users, ids),
      getTenants: async (ids) => pick(world.tenants, ids),
      membershipsOfUser: async (userId) => world.memberships.filter((m) => m.userId === userId),
    },
    partners: {
      getPartners: async (ids) => pick(data().partners, ids),
      getPartnerGroups: async (ids) => pick(data().partnerGroups, ids),
      getEnvelopeProfiles: async (ids) => pick(data().envelopeProfiles, ids),
      groupsOfPartners: async (ids) => ids.map(groupsOf),
      envelopeProfilesOfPartners: async (ids) =>
        ids.map((id) => data().envelopeProfiles.filter((e) => e.partnerId === id)),
    },
    channels: { getChannels: async (ids) => pick(data().channels, ids) },
    routes: { getRoutes: async (ids) => pick(data().routes, ids) },
    rules: { getRules: async (ids) => pick(data().rules, ids) },
    grammars: mockGrammarsSource(data, clock),
    mappings: mockMappingsSource(data, clock, () => userId),
    mappingTests: mockMappingTestsSource(clock),
    codeLists: mockCodeListsSource(data, clock),
    counters: mockCountersSource(data),
    runs: { getRuns: async (ids) => pick(data().runs, ids) },
    stats: {},
    admin: mockAdminSource(world, tenantId, data, clock),
    bundles: mockBundlesSource(world, tenantId, data, clock),
    uploads: mockUploadsSource(clock),
  };
}
