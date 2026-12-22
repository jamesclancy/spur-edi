import { createHash } from 'node:crypto';
import { editypeSchema, isSpurError, mappingTestCaseCtxFixtureSchema, newId } from '@spur/domain';
import { z } from 'zod';
import type { AuditEntry } from '../audit.ts';
import { builder, type SpurContext } from '../builder.ts';
import type { MappingRec, MappingTestCaseRec, MappingVersionRec } from '../records.ts';
import { type MappingCaseRun, type MappingTestRun, userOrNull } from '../sources/index.ts';
import { resolveUploadKey, UPLOAD_TTL_SECONDS, type UploadPurpose } from '../uploads.ts';
import { User } from './admin.ts';
import {
  byId,
  codeSchema,
  compact,
  done,
  EditypeEnum,
  failed,
  idSchema,
  loadOrThrow,
  mustGet,
  nameSchema,
  payloadOf,
  type UserErrorShape,
  upsert,
  validate,
  vocabEnum,
} from './common.ts';
import { ScriptError, ValidationIssue } from './issues.ts';

/** The mapping SDK version stub drafts are saved against (WP-007 defines the SDK). */
const SDK_VERSION = '0.0.0';

const MappingVersionStatusEnum = vocabEnum('MappingVersionStatus', ['draft', 'published']);

export const MappingVersion = builder.objectRef<MappingVersionRec>('MappingVersion');
// Declared before either is implemented: each type refers to the other.
export const Mapping = builder.objectRef<MappingRec>('Mapping');

MappingVersion.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    version: t.exposeInt('version'),
    status: t.expose('status', { type: MappingVersionStatusEnum }),
    source: t.exposeString('source'),
    sdkVersion: t.exposeString('sdkVersion'),
    sourceHash: t.exposeString('sourceHash'),
    notes: t.exposeString('notes', { nullable: true }),
    createdBy: t.field({
      type: User,
      nullable: true,
      resolve: (v, _, ctx) => userOrNull(ctx, v.createdById),
    }),
    createdAt: t.expose('createdAt', { type: 'DateTime' }),
    mapping: t.field({
      type: Mapping,
      description: 'The mapping this version belongs to.',
      resolve: (v, _, ctx) => loadOrThrow(ctx.loaders.mapping, v.mappingId, 'Mapping'),
    }),
  }),
});

type TestFile = 'input' | 'expected';

/** The audit entry of a presigned test-case file download (REQ-API-005, REQ-SEC-008, CR-027). */
export function testFileDownloadAudit(testCase: MappingTestCaseRec, file: TestFile): AuditEntry {
  return {
    action: 'downloadMappingTestFile',
    entityType: 'mapping_test_case',
    entityId: testCase.id,
    after: { file },
  };
}

/** A test-case file presigned for 5 minutes and audited; null when the case has no such file. */
async function testFileUrl(
  ctx: SpurContext,
  testCase: MappingTestCaseRec,
  file: TestFile,
): Promise<string | null> {
  const key = file === 'input' ? testCase.inputKey : testCase.expectedKey;
  if (key === undefined) return null;
  const url = await ctx.sources.mappingTests.fileUrl(key, UPLOAD_TTL_SECONDS);
  if (url !== null) await ctx.audit.record(testFileDownloadAudit(testCase, file));
  return url;
}

const MappingTestCase = builder.objectRef<MappingTestCaseRec>('MappingTestCase').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    name: t.exposeString('name'),
    ctxFixture: t.expose('ctxFixture', { type: 'JSON' }),
    inputDownloadUrl: t.string({
      authScopes: { operator: true },
      nullable: true,
      description:
        "Presigned GET for the case's input file, valid for 5 minutes; every call is audited\n(REQ-API-005). Null when the case has no input file.",
      resolve: (c, _, ctx) => testFileUrl(ctx, c, 'input'),
    }),
    expectedDownloadUrl: t.string({
      authScopes: { operator: true },
      nullable: true,
      description:
        "Presigned GET for the case's expected output file, valid for 5 minutes; every call is\naudited (REQ-API-005). Null when the case has no expected file.",
      resolve: (c, _, ctx) => testFileUrl(ctx, c, 'expected'),
    }),
  }),
});

Mapping.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    code: t.exposeString('code'),
    name: t.exposeString('name'),
    fromEditype: t.expose('fromEditype', { type: EditypeEnum }),
    fromMessageType: t.exposeString('fromMessageType'),
    toEditype: t.expose('toEditype', { type: EditypeEnum }),
    toMessageType: t.exposeString('toMessageType'),
    currentVersion: t.field({
      type: MappingVersion,
      nullable: true,
      resolve: (m) => byId(m.versions, m.currentVersionId),
    }),
    draft: t.field({
      type: MappingVersion,
      nullable: true,
      resolve: (m) => byId(m.versions, m.draftVersionId),
    }),
    versions: t.expose('versions', { type: [MappingVersion] }),
    testCases: t.expose('testCases', { type: [MappingTestCase] }),
  }),
});

const MappingDraftInput = builder.inputType('MappingDraftInput', {
  fields: (t) => ({
    mappingId: t.id(),
    code: t.string({ required: true }),
    name: t.string({ required: true }),
    fromEditype: t.field({ type: EditypeEnum, required: true }),
    fromMessageType: t.string({ required: true }),
    toEditype: t.field({ type: EditypeEnum, required: true }),
    toMessageType: t.string({ required: true }),
    source: t.string({ required: true }),
  }),
});

const MappingTestCaseInput = builder.inputType('MappingTestCaseInput', {
  fields: (t) => ({
    id: t.id(),
    mappingId: t.id({ required: true }),
    name: t.string({ required: true }),
    inputUploadKey: t.string(),
    expectedUploadKey: t.string(),
    ctxFixture: t.field({ type: 'JSON' }),
  }),
});

const messageType = z.string().trim().min(1, 'Must not be empty');
const mappingDraftInputSchema = z.object({
  mappingId: idSchema.optional(),
  code: codeSchema,
  name: nameSchema,
  fromEditype: editypeSchema,
  fromMessageType: messageType,
  toEditype: editypeSchema,
  toMessageType: messageType,
  source: z.string().min(1, 'Must not be empty'),
});

const mappingTestCaseInputSchema = z.object({
  id: idSchema.optional(),
  mappingId: idSchema,
  name: nameSchema,
  inputUploadKey: z.string().min(1).optional(),
  expectedUploadKey: z.string().min(1).optional(),
  ctxFixture: mappingTestCaseCtxFixtureSchema.optional(),
});

const MappingPayload = payloadOf('MappingPayload', 'mapping', Mapping);
const MappingTestCasePayload = payloadOf('MappingTestCasePayload', 'testCase', MappingTestCase);

const MappingTestCaseResult = builder.objectRef<MappingCaseRun>('MappingTestCaseResult').implement({
  fields: (t) => ({
    testCase: t.expose('testCase', { type: MappingTestCase }),
    passed: t.exposeBoolean('passed'),
    diff: t.exposeString('diff', { nullable: true }),
    error: t.expose('error', { type: ScriptError, nullable: true }),
    output: t.field({
      // Derived from payload data: the same capability as Artifact.tree (CR-027).
      authScopes: { operator: true },
      type: 'JSON',
      nullable: true,
      description:
        'The output the mapping produced for this case, as a tree. Null when the run raised a\nScriptError or produced nothing.',
      resolve: (r) => r.output ?? null,
    }),
  }),
});

type MappingTestReportShape = Pick<MappingTestRun, 'cases' | 'warnings'> & {
  passed: number;
  failed: number;
};
const MappingTestReport = builder.objectRef<MappingTestReportShape>('MappingTestReport').implement({
  description: 'Results of running a mapping against its test cases (REQ-SCR-011).',
  fields: (t) => ({
    passed: t.exposeInt('passed'),
    failed: t.exposeInt('failed'),
    cases: t.expose('cases', { type: [MappingTestCaseResult] }),
    warnings: t.expose('warnings', {
      type: [ValidationIssue],
      description:
        'Test bench usage warnings (section 14): an output field marked `usage: required` that the\nmapping never sets, and an input field marked `not-used` that it reads. Empty when none.',
    }),
  }),
});

/**
 * The staging key a test case names, checked against the tenant and the purpose (REQ-SEC-001,
 * SPEC-Q-138: one answer for every failed check); null when absent, a user error when invalid.
 */
function testUploadKey(
  ctx: Pick<SpurContext, 'principal'>,
  field: 'inputUploadKey' | 'expectedUploadKey',
  key: string | undefined,
): { key: string | undefined } | UserErrorShape {
  if (key === undefined) return { key };
  const purpose: UploadPurpose =
    field === 'inputUploadKey' ? 'mapping_test_input' : 'mapping_test_expected';
  try {
    return { key: resolveUploadKey(ctx, key, purpose) };
  } catch (error) {
    if (!isSpurError(error) || error.code !== 'FIELD_INVALID') throw error;
    return {
      field: ['input', field],
      code: 'FIELD_INVALID',
      message: 'Not an upload key of this tenant and purpose',
    };
  }
}

builder.queryFields((t) => ({
  mappings: t.field({
    type: [Mapping],
    args: { search: t.arg.string() },
    resolve: (_, { search }, ctx) =>
      ctx.data.mappings.filter(
        (m) => !search || `${m.code} ${m.name}`.toLowerCase().includes(search.toLowerCase()),
      ),
  }),
  mapping: t.field({
    type: Mapping,
    nullable: true,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => byId(ctx.data.mappings, id),
  }),
}));

builder.mutationFields((t) => ({
  saveMappingDraft: t.field({
    authScopes: { developer: true },
    type: MappingPayload,
    args: { input: t.arg({ type: MappingDraftInput, required: true }) },
    resolve: (_, { input }, ctx) => {
      const v = validate(mappingDraftInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('mapping', v.errors);
      const { mappingId, source, ...rest } = v.value;
      const existing = mappingId ? mustGet(ctx.data.mappings, mappingId, 'Mapping') : null;
      const mapping: MappingRec = existing ?? {
        ...rest,
        id: newId(ctx.clock),
        currentVersionId: null,
        draftVersionId: null,
        versions: [],
        testCases: [],
      };
      Object.assign(mapping, rest);
      const draft: MappingVersionRec = {
        id: mapping.draftVersionId ?? newId(ctx.clock),
        mappingId: mapping.id,
        version:
          Math.max(0, ...mapping.versions.map((x) => x.version)) + (mapping.draftVersionId ? 0 : 1),
        status: 'draft',
        source,
        sdkVersion: SDK_VERSION,
        sourceHash: createHash('sha256').update(source).digest('hex'),
        notes: null,
        createdById: ctx.principal.userId,
        createdAt: ctx.clock.now().toISOString(),
      };
      upsert(mapping.versions, draft);
      mapping.draftVersionId = draft.id;
      return done('mapping', upsert(ctx.data.mappings, mapping));
    },
  }),
  upsertMappingTestCase: t.field({
    authScopes: { developer: true },
    type: MappingTestCasePayload,
    args: { input: t.arg({ type: MappingTestCaseInput, required: true }) },
    resolve: (_, { input }, ctx) => {
      const v = validate(mappingTestCaseInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('testCase', v.errors);
      const inputFile = testUploadKey(ctx, 'inputUploadKey', v.value.inputUploadKey);
      const expectedFile = testUploadKey(ctx, 'expectedUploadKey', v.value.expectedUploadKey);
      const keyErrors = [inputFile, expectedFile].filter((r): r is UserErrorShape => !('key' in r));
      if (keyErrors.length > 0) return failed('testCase', keyErrors);
      const mapping = mustGet(ctx.data.mappings, v.value.mappingId, 'Mapping');
      const existing = v.value.id
        ? mustGet(mapping.testCases, v.value.id, 'MappingTestCase')
        : null;
      // An update without a new upload keeps the case's file (CR-027 mock source).
      const inputKey = ('key' in inputFile ? inputFile.key : undefined) ?? existing?.inputKey;
      const expectedKey =
        ('key' in expectedFile ? expectedFile.key : undefined) ?? existing?.expectedKey;
      const testCase: MappingTestCaseRec = {
        id: v.value.id ?? newId(ctx.clock),
        name: v.value.name,
        ctxFixture: v.value.ctxFixture ?? {},
        ...(inputKey === undefined ? {} : { inputKey }),
        ...(expectedKey === undefined ? {} : { expectedKey }),
      };
      return done('testCase', upsert(mapping.testCases, testCase));
    },
  }),
  testMapping: t.field({
    authScopes: { developer: true },
    type: MappingTestReport,
    args: { mappingId: t.arg.id({ required: true }), draft: t.arg.boolean({ required: true }) },
    resolve: async (_, { mappingId, draft }, ctx) => {
      const mapping = mustGet(ctx.data.mappings, mappingId, 'Mapping');
      const { cases, warnings } = await ctx.sources.mappingTests.run(mapping, draft);
      const passed = cases.filter((c) => c.passed).length;
      // Warnings never change passed or failed (REQ-SCR-011).
      return { passed, failed: cases.length - passed, cases, warnings };
    },
  }),
  publishMapping: t.field({
    authScopes: { developer: true },
    type: MappingPayload,
    args: {
      mappingId: t.arg.id({ required: true }),
      notes: t.arg.string(),
      overrideReason: t.arg.string(),
    },
    resolve: (_, { mappingId, notes }, ctx) => {
      const mapping = mustGet(ctx.data.mappings, mappingId, 'Mapping');
      const draft = byId(mapping.versions, mapping.draftVersionId);
      if (draft === null) {
        return failed('mapping', [
          {
            field: ['mappingId'],
            code: 'CONFLICT',
            message: 'The mapping has no draft to publish',
          },
        ]);
      }
      draft.status = 'published';
      draft.notes = notes ?? null;
      mapping.currentVersionId = draft.id;
      mapping.draftVersionId = null;
      return done('mapping', mapping);
    },
  }),
}));
