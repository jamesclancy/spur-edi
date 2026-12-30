import { codeListEntryValuesSchemaFor } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import type { CodeListEntryRec, CodeListRec } from '../records.ts';
import type { SourceResult } from '../sources/index.ts';
import { checkedUploadKey, NOT_AN_UPLOAD_KEY } from '../uploads.ts';
import {
  codeSchema,
  compact,
  connectionOf,
  done,
  failed,
  INCLUDE_ARCHIVED,
  idSchema,
  nameSchema,
  notFound,
  page,
  pageArgs,
  payloadOf,
  unarchived,
  validate,
  vocabEnum,
} from './common.ts';

const ImportModeEnum = vocabEnum('ImportMode', ['merge', 'replace']);

const CodeListEntry = builder.objectRef<CodeListEntryRec>('CodeListEntry').implement({
  fields: (t) => ({
    key: t.exposeString('key'),
    values: t.expose('values', { type: 'JSON' }),
  }),
});
const CodeListEntryConnection = connectionOf(CodeListEntry);

export const CodeList = builder.objectRef<CodeListRec>('CodeList').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    code: t.exposeString('code'),
    name: t.exposeString('name'),
    columns: t.exposeStringList('columns'),
    updatedAt: t.expose('updatedAt', { type: 'DateTime' }),
    entries: t.field({
      type: CodeListEntryConnection,
      args: { search: t.arg.string(), ...pageArgs() },
      // SPEC-Q-245: the list's matching entries are read whole and paged here; the loader reads
      // the entries of every list in the request at once (REQ-API-007).
      resolve: async (list, { search, ...args }, ctx) =>
        page(
          args,
          await ctx.loaders.codeListEntries.load({ listId: list.id, search: search ?? null }),
        ),
    }),
  }),
});

const CodeListEntryInput = builder.inputType('CodeListEntryInput', {
  fields: (t) => ({
    key: t.string({ required: true }),
    values: t.field({ type: 'JSON', required: true }),
  }),
});

const CodeListInput = builder.inputType('CodeListInput', {
  fields: (t) => ({
    id: t.id(),
    code: t.string({ required: true }),
    name: t.string({ required: true }),
    columns: t.stringList({ required: true }),
    entries: t.field({ type: [CodeListEntryInput] }),
  }),
});

const codeListInputSchema = z
  .object({
    id: idSchema.optional(),
    code: codeSchema,
    name: nameSchema,
    columns: z.array(z.string().trim().min(1)).min(1, 'At least one column'),
    entries: z.array(z.object({ key: z.string().min(1), values: z.unknown() })).optional(),
  })
  .superRefine((input, ctx) => {
    const schema = codeListEntryValuesSchemaFor(input.columns);
    input.columns.forEach((column, i) => {
      if (input.columns.indexOf(column) !== i) {
        ctx.addIssue({ code: 'custom', path: ['columns', i], message: 'Duplicate column' });
      }
    });
    const keys = new Set<string>();
    input.entries?.forEach((entry, i) => {
      if (keys.has(entry.key)) {
        ctx.addIssue({ code: 'custom', path: ['entries', i, 'key'], message: 'Duplicate key' });
      }
      keys.add(entry.key);
      for (const issue of schema.safeParse(entry.values).error?.issues ?? []) {
        ctx.addIssue({
          code: 'custom',
          path: ['entries', i, 'values', ...issue.path],
          message: issue.message,
        });
      }
    });
  });

const CodeListPayload = payloadOf('CodeListPayload', 'codeList', CodeList);

const payload = (result: SourceResult<CodeListRec>) =>
  'ok' in result ? done('codeList', result.ok) : failed('codeList', result.errors);

builder.queryFields((t) => ({
  codeLists: t.field({
    type: [CodeList],
    args: { includeArchived: t.arg.boolean(INCLUDE_ARCHIVED) },
    resolve: async (_, { includeArchived }, ctx) =>
      unarchived(await ctx.sources.codeLists.list(), includeArchived),
  }),
  codeList: t.field({
    type: CodeList,
    nullable: true,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => (await ctx.sources.codeLists.getCodeLists([id]))[0] ?? null,
  }),
}));

builder.mutationFields((t) => ({
  upsertCodeList: t.field({
    authScopes: { developer: true },
    type: CodeListPayload,
    args: { input: t.arg({ type: CodeListInput, required: true }) },
    resolve: async (_, { input }, ctx) => {
      const v = validate(codeListInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('codeList', v.errors);
      const { id, entries, ...rest } = v.value;
      return payload(
        await ctx.sources.codeLists.upsert(
          {
            ...rest,
            ...(id ? { id } : {}),
            ...(entries ? { entries: entries.map((e) => ({ key: e.key, values: e.values })) } : {}),
          },
          (entry, tx) => ctx.audit.record(entry, { tx }),
        ),
      );
    },
  }),
  importCodeListCsv: t.field({
    authScopes: { developer: true },
    type: CodeListPayload,
    args: {
      codeListId: t.arg.id({ required: true }),
      uploadKey: t.arg.string({ required: true }),
      mode: t.arg({ type: ImportModeEnum, required: true }),
    },
    resolve: async (_, { codeListId, uploadKey, mode }, ctx) => {
      const key = checkedUploadKey(ctx, uploadKey, 'code_list_csv');
      if (key === null) {
        return failed('codeList', [
          { field: ['uploadKey'], code: 'FIELD_INVALID', message: NOT_AN_UPLOAD_KEY },
        ]);
      }
      const result = await ctx.sources.codeLists.importCsv(codeListId, key, mode, (entry, tx) =>
        ctx.audit.record(entry, { tx }),
      );
      if (result === null) throw notFound('CodeList', codeListId);
      return payload(result);
    },
  }),
}));
