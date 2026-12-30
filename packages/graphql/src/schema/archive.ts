import {
  type ArchivePayloadRec,
  CONFIG_KINDS,
  type ConfigKind,
  type ConfigUsageRec,
  isoOrNull,
} from '../archive.ts';
import { recordAudit } from '../audit.ts';
import { builder } from '../builder.ts';
import { Channel } from './channels.ts';
import { CodeList } from './code-lists.ts';
import { notFound, UserError } from './common.ts';
import { Grammar } from './grammars.ts';
import { Mapping } from './mappings.ts';
import { EnvelopeProfile, Partner, PartnerGroup } from './partners.ts';
import { Route } from './routes.ts';
import { TranslationRule } from './rules.ts';

// WP-822, CR-087, REQ-API-012: archive and restore of configuration items, and where-used.

const ConfigKindEnum = builder.enumType('ConfigKind', { values: CONFIG_KINDS });

const ConfigUsage = builder.objectRef<ConfigUsageRec>('ConfigUsage').implement({
  fields: (t) => ({
    kind: t.expose('kind', { type: ConfigKindEnum }),
    id: t.exposeID('id'),
    code: t.exposeString('code', { nullable: true }),
    name: t.exposeString('name', { nullable: true }),
    archived: t.exposeBoolean('archived', {
      description:
        'True when the referring item is itself archived; archived referrers never block.',
    }),
  }),
});

const ArchivePayload = builder.objectRef<ArchivePayloadRec>('ArchivePayload').implement({
  fields: (t) => ({
    kind: t.expose('kind', { type: ConfigKindEnum }),
    id: t.exposeID('id'),
    archivedAt: t.expose('archivedAt', { type: 'DateTime', nullable: true }),
    errors: t.expose('errors', {
      type: [UserError],
      description: 'Code IN_USE with `usages` set when an active item refers to this one.',
    }),
    usages: t.expose('usages', { type: [ConfigUsage] }),
  }),
});

// `archivedAt` on each archivable type (CR-087 section 2).
const archivedAt = {
  type: 'DateTime',
  nullable: true,
  description: 'When the item was archived (CR-087); null when it is not.',
  resolve: (r: { archivedAt?: Date | string | null }) => isoOrNull(r.archivedAt),
} as const;
for (const ref of [
  Channel,
  Route,
  TranslationRule,
  Partner,
  PartnerGroup,
  EnvelopeProfile,
  Grammar,
  Mapping,
  CodeList,
]) {
  builder.objectField(ref as typeof Channel, 'archivedAt', (t) => t.field(archivedAt));
}

const LABEL: Readonly<Record<ConfigKind, string>> = {
  CHANNEL: 'Channel',
  ROUTE: 'Route',
  TRANSLATION_RULE: 'TranslationRule',
  PARTNER: 'Partner',
  PARTNER_GROUP: 'PartnerGroup',
  ENVELOPE_PROFILE: 'EnvelopeProfile',
  GRAMMAR: 'Grammar',
  MAPPING: 'Mapping',
  CODE_LIST: 'CodeList',
};

/** The source's answer, NOT_FOUND when the id names no item of the kind in the tenant. */
const found = <T>(kind: ConfigKind, id: string, value: T | null): T => {
  if (value === null) throw notFound(LABEL[kind], id);
  return value;
};

builder.queryFields((t) => ({
  usages: t.field({
    authScopes: { viewer: true },
    description: 'Active and archived items that refer to the given item (where-used).',
    type: [ConfigUsage],
    args: {
      kind: t.arg({ type: ConfigKindEnum, required: true }),
      id: t.arg.id({ required: true }),
    },
    resolve: async (_, { kind, id }, ctx) =>
      found(kind, id, await ctx.sources.archive.usages(kind, id)),
  }),
}));

builder.mutationFields((t) => ({
  archiveConfigItem: t.field({
    authScopes: { developer: true },
    description: 'Developer or Admin. Refused with IN_USE while an active item refers to it.',
    type: ArchivePayload,
    args: {
      kind: t.arg({ type: ConfigKindEnum, required: true }),
      id: t.arg.id({ required: true }),
    },
    resolve: async (_, { kind, id }, ctx) =>
      found(kind, id, await ctx.sources.archive.archive(kind, id, recordAudit(ctx))),
  }),
  restoreConfigItem: t.field({
    authScopes: { developer: true },
    description:
      'Developer or Admin. Refused with CONFLICT when a restored item would collide (code, or a translation-rule tie).',
    type: ArchivePayload,
    args: {
      kind: t.arg({ type: ConfigKindEnum, required: true }),
      id: t.arg.id({ required: true }),
    },
    resolve: async (_, { kind, id }, ctx) =>
      found(kind, id, await ctx.sources.archive.restore(kind, id, recordAudit(ctx))),
  }),
}));
