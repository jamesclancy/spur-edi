import { editypeSchema, grammarBodyBaseSchema } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import { apiError } from '../errors.ts';
import type { GrammarRec } from '../records.ts';
import { loadOrNull, type ParseResultShape, type SourceResult } from '../sources/index.ts';
import { checkedUploadKey, NOT_AN_UPLOAD_KEY } from '../uploads.ts';
import {
  compact,
  done,
  EditypeEnum,
  failed,
  INCLUDE_ARCHIVED,
  idSchema,
  notFound,
  payloadOf,
  unarchived,
  validate,
  vocabEnum,
} from './common.ts';
import { ValidationIssue } from './issues.ts';

const GrammarStatusEnum = vocabEnum('GrammarStatus', ['draft', 'published', 'retired']);

export const Grammar = builder.objectRef<GrammarRec>('Grammar');
Grammar.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    editype: t.expose('editype', { type: EditypeEnum }),
    messageType: t.exposeString('messageType'),
    version: t.exposeInt('version'),
    status: t.expose('status', { type: GrammarStatusEnum }),
    shared: t.exposeBoolean('shared', { description: 'True for a shared grammar pack.' }),
    extends: t.field({
      type: Grammar,
      nullable: true,
      resolve: (g, _, ctx) => loadOrNull(ctx.loaders.grammar, g.extendsId),
    }),
    title: t.exposeString('title', { nullable: true }),
    description: t.exposeString('description', { nullable: true }),
    body: t.expose('body', { type: 'JSON' }),
    checksum: t.exposeString('checksum'),
  }),
});

const GrammarInput = builder.inputType('GrammarInput', {
  fields: (t) => ({
    id: t.id(),
    editype: t.field({ type: EditypeEnum, required: true }),
    messageType: t.string({ required: true }),
    extendsId: t.id(),
    body: t.field({ type: 'JSON', required: true }),
  }),
});

const grammarInputSchema = z.object({
  id: idSchema.optional(),
  editype: editypeSchema,
  messageType: z.string().trim().min(1, 'Must not be empty'),
  extendsId: idSchema.optional(),
  body: grammarBodyBaseSchema,
});

const GrammarPayload = payloadOf('GrammarPayload', 'grammar', Grammar);

const ParseResult = builder.objectRef<ParseResultShape>('ParseResult').implement({
  fields: (t) => ({
    ok: t.exposeBoolean('ok'),
    documents: t.exposeInt('documents'),
    tree: t.expose('tree', { type: 'JSON', nullable: true }),
    issues: t.expose('issues', { type: [ValidationIssue] }),
  }),
});

/** A source result as a payload: the record, or the user errors. */
const payload = (result: SourceResult<GrammarRec>) =>
  'ok' in result ? done('grammar', result.ok) : failed('grammar', result.errors);

builder.queryFields((t) => ({
  grammars: t.field({
    type: [Grammar],
    args: {
      editype: t.arg({ type: EditypeEnum }),
      search: t.arg.string(),
      includeArchived: t.arg.boolean(INCLUDE_ARCHIVED),
    },
    resolve: async (_, { editype, search, includeArchived }, ctx) =>
      unarchived(
        await ctx.sources.grammars.list({
          ...(editype == null ? {} : { editype }),
          ...(search ? { search } : {}),
        }),
        includeArchived,
      ),
  }),
  grammar: t.field({
    type: Grammar,
    nullable: true,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => ctx.loaders.grammar.load(id),
  }),
}));

builder.mutationFields((t) => ({
  saveGrammarDraft: t.field({
    authScopes: { developer: true },
    type: GrammarPayload,
    args: { input: t.arg({ type: GrammarInput, required: true }) },
    resolve: async (_, { input }, ctx) => {
      const v = validate(grammarInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('grammar', v.errors);
      const { id, extendsId, ...rest } = v.value;
      return payload(
        await ctx.sources.grammars.saveDraft(
          { ...rest, ...(id ? { id } : {}), ...(extendsId ? { extendsId } : {}) },
          (entry, tx) => ctx.audit.record(entry, { tx }),
        ),
      );
    },
  }),
  publishGrammar: t.field({
    authScopes: { developer: true },
    type: GrammarPayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => {
      const result = await ctx.sources.grammars.publish(id, (entry, tx) =>
        ctx.audit.record(entry, { tx }),
      );
      if (result === null) throw notFound('Grammar', id);
      return payload(result);
    },
  }),
  parseSample: t.field({
    authScopes: { developer: true },
    type: ParseResult,
    args: { grammarId: t.arg.id({ required: true }), uploadKey: t.arg.string({ required: true }) },
    resolve: async (_, { grammarId, uploadKey }, ctx) => {
      // FIELD_INVALID for a key of another tenant or purpose (REQ-SEC-001, SPEC-Q-138).
      const key = checkedUploadKey(ctx, uploadKey, 'sample');
      if (key === null) throw apiError('BAD_USER_INPUT', NOT_AN_UPLOAD_KEY);
      const result = await ctx.sources.grammars.parseSample(grammarId, key);
      if (result === null) throw notFound('Grammar', grammarId);
      return result;
    },
  }),
}));
