import { createHash } from 'node:crypto';
import { editypeSchema, grammarBodyBaseSchema, newId } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import type { GrammarRec } from '../records.ts';
import { loadOrNull } from '../sources/index.ts';
import {
  byId,
  compact,
  done,
  EditypeEnum,
  failed,
  idSchema,
  mustGet,
  payloadOf,
  upsert,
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

const ParseResult = builder
  .objectRef<{ ok: boolean; documents: number; tree: unknown }>('ParseResult')
  .implement({
    fields: (t) => ({
      ok: t.exposeBoolean('ok'),
      documents: t.exposeInt('documents'),
      tree: t.expose('tree', { type: 'JSON', nullable: true }),
      issues: t.field({ type: [ValidationIssue], resolve: () => [] }),
    }),
  });

const checksum = (body: unknown) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

builder.queryFields((t) => ({
  grammars: t.field({
    type: [Grammar],
    args: { editype: t.arg({ type: EditypeEnum }), search: t.arg.string() },
    resolve: (_, { editype, search }, ctx) =>
      ctx.data.grammars.filter(
        (g) =>
          (editype == null || g.editype === editype) &&
          (!search ||
            `${g.messageType} ${g.title ?? ''}`.toLowerCase().includes(search.toLowerCase())),
      ),
  }),
  grammar: t.field({
    type: Grammar,
    nullable: true,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => byId(ctx.data.grammars, id),
  }),
}));

builder.mutationFields((t) => ({
  saveGrammarDraft: t.field({
    authScopes: { developer: true },
    type: GrammarPayload,
    args: { input: t.arg({ type: GrammarInput, required: true }) },
    resolve: (_, { input }, ctx) => {
      const v = validate(grammarInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('grammar', v.errors);
      const { id, extendsId, ...rest } = v.value;
      const existing = id ? mustGet(ctx.data.grammars, id, 'Grammar') : null;
      if (extendsId) mustGet(ctx.data.grammars, extendsId, 'Grammar');
      const grammar: GrammarRec = {
        title: null,
        description: null,
        ...existing,
        ...rest,
        id: existing?.id ?? newId(ctx.clock),
        version: existing?.version ?? 1,
        status: 'draft',
        shared: false,
        extendsId: extendsId ?? null,
        checksum: checksum(rest.body),
      };
      return done('grammar', upsert(ctx.data.grammars, grammar));
    },
  }),
  publishGrammar: t.field({
    authScopes: { developer: true },
    type: GrammarPayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => {
      const grammar = mustGet(ctx.data.grammars, id, 'Grammar');
      grammar.status = 'published';
      return done('grammar', grammar);
    },
  }),
  parseSample: t.field({
    authScopes: { developer: true },
    type: ParseResult,
    args: { grammarId: t.arg.id({ required: true }), uploadKey: t.arg.string({ required: true }) },
    resolve: (_, { grammarId }, ctx) => {
      const grammar = mustGet(ctx.data.grammars, grammarId, 'Grammar');
      return { ok: true, documents: 1, tree: { messageType: grammar.messageType, segments: [] } };
    },
  }),
}));
