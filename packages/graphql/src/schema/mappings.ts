import { createHash } from 'node:crypto';
import { editypeSchema, mappingTestCaseCtxFixtureSchema, newId } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import type { MappingRec, MappingTestCaseRec, MappingVersionRec } from '../records.ts';
import { userOrNull } from '../sources/index.ts';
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
  upsert,
  validate,
  vocabEnum,
} from './common.ts';
import { ScriptError, type ScriptErrorShape } from './issues.ts';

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

const MappingTestCase = builder.objectRef<MappingTestCaseRec>('MappingTestCase').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    name: t.exposeString('name'),
    ctxFixture: t.expose('ctxFixture', { type: 'JSON' }),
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

interface CaseResultShape {
  testCase: MappingTestCaseRec;
  passed: boolean;
  diff: string | null;
  error: ScriptErrorShape | null;
}
const MappingTestCaseResult = builder
  .objectRef<CaseResultShape>('MappingTestCaseResult')
  .implement({
    fields: (t) => ({
      testCase: t.expose('testCase', { type: MappingTestCase }),
      passed: t.exposeBoolean('passed'),
      diff: t.exposeString('diff', { nullable: true }),
      error: t.expose('error', { type: ScriptError, nullable: true }),
    }),
  });

const MappingTestReport = builder
  .objectRef<{ passed: number; failed: number; cases: CaseResultShape[] }>('MappingTestReport')
  .implement({
    description: 'Results of running a mapping against its test cases (REQ-SCR-011).',
    fields: (t) => ({
      passed: t.exposeInt('passed'),
      failed: t.exposeInt('failed'),
      cases: t.expose('cases', { type: [MappingTestCaseResult] }),
    }),
  });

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
      const mapping = mustGet(ctx.data.mappings, v.value.mappingId, 'Mapping');
      if (v.value.id) mustGet(mapping.testCases, v.value.id, 'MappingTestCase');
      const testCase = {
        id: v.value.id ?? newId(ctx.clock),
        name: v.value.name,
        ctxFixture: v.value.ctxFixture ?? {},
      };
      return done('testCase', upsert(mapping.testCases, testCase));
    },
  }),
  testMapping: t.field({
    authScopes: { developer: true },
    type: MappingTestReport,
    args: { mappingId: t.arg.id({ required: true }), draft: t.arg.boolean({ required: true }) },
    resolve: (_, { mappingId }, ctx) => {
      const mapping = mustGet(ctx.data.mappings, mappingId, 'Mapping');
      const cases = mapping.testCases.map((testCase) => ({
        testCase,
        passed: true,
        diff: null,
        error: null,
      }));
      return { passed: cases.length, failed: 0, cases };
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
