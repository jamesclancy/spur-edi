import { codeListEntryValuesSchemaFor, newId } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import type { CodeListEntryRec, CodeListRec } from '../records.ts';
import {
  byId,
  codeSchema,
  compact,
  connectionOf,
  done,
  failed,
  idSchema,
  mustGet,
  nameSchema,
  page,
  pageArgs,
  payloadOf,
  upsert,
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

const CodeList = builder.objectRef<CodeListRec>('CodeList').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    code: t.exposeString('code'),
    name: t.exposeString('name'),
    columns: t.exposeStringList('columns'),
    updatedAt: t.expose('updatedAt', { type: 'DateTime' }),
    entries: t.field({
      type: CodeListEntryConnection,
      args: { search: t.arg.string(), ...pageArgs() },
      resolve: (list, { search, ...args }) => {
        const s = search?.toLowerCase();
        const rows = list.entries.filter(
          (e) => !s || `${e.key} ${JSON.stringify(e.values)}`.toLowerCase().includes(s),
        );
        return page(args, rows);
      },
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
    input.entries?.forEach((entry, i) => {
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

builder.queryFields((t) => ({
  codeLists: t.field({ type: [CodeList], resolve: (_, __, ctx) => ctx.data.codeLists }),
  codeList: t.field({
    type: CodeList,
    nullable: true,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => byId(ctx.data.codeLists, id),
  }),
}));

builder.mutationFields((t) => ({
  upsertCodeList: t.field({
    authScopes: { developer: true },
    type: CodeListPayload,
    args: { input: t.arg({ type: CodeListInput, required: true }) },
    resolve: (_, { input }, ctx) => {
      const v = validate(codeListInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('codeList', v.errors);
      const { id, entries, ...rest } = v.value;
      const existing = id ? mustGet(ctx.data.codeLists, id, 'CodeList') : null;
      const list: CodeListRec = {
        entries: [],
        ...existing,
        ...rest,
        id: existing?.id ?? newId(ctx.clock),
        updatedAt: ctx.clock.now().toISOString(),
      };
      if (entries) list.entries = entries;
      return done('codeList', upsert(ctx.data.codeLists, list));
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
    resolve: (_, { codeListId, uploadKey }, ctx) => {
      const list = mustGet(ctx.data.codeLists, codeListId, 'CodeList');
      if (uploadKey.trim() === '') {
        return failed('codeList', [
          { field: ['uploadKey'], code: 'CONFIG_INVALID', message: 'Must not be empty' },
        ]);
      }
      // The stub does not read the CSV; the import runs in WP-504.
      list.updatedAt = ctx.clock.now().toISOString();
      return done('codeList', list);
    },
  }),
}));
