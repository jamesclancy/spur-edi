import { idSchema } from '@spur/domain';
import { and, eq, inArray, isNotNull, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import {
  channel,
  codeList,
  envelopeProfile,
  grammar,
  mapping,
  mappingVersion,
  partner,
  partnerGroup,
  partnerGroupMember,
  route,
  routeInbound,
  routeOutbound,
  translationRule,
} from '../../schema/index.ts';
import type { TenantTx } from '../tenant.ts';

// Archive and restore of configuration items (WP-822, CR-087, REQ-API-012, Q-964). Every call
// runs in a `withTenant` transaction, so row-level security keeps it to the caller's tenant
// (REQ-SEC-001). An archived row keeps resolving by id; lists, pickers, the snapshot and bundle
// exports leave it out.

/** The archivable kinds (`ConfigKind`). */
export const CONFIG_KINDS = [
  'CHANNEL',
  'ROUTE',
  'TRANSLATION_RULE',
  'PARTNER',
  'PARTNER_GROUP',
  'ENVELOPE_PROFILE',
  'GRAMMAR',
  'MAPPING',
  'CODE_LIST',
] as const;
export type ConfigKind = (typeof CONFIG_KINDS)[number];

/** The kinds with an `active` flag: archiving one also sets `active = false` (CR-087). */
export const DEACTIVATED_ON_ARCHIVE: readonly ConfigKind[] = [
  'CHANNEL',
  'ROUTE',
  'TRANSLATION_RULE',
  'PARTNER',
];

/** One item as archive and where-used name it. */
export interface ConfigItem {
  kind: ConfigKind;
  id: string;
  code: string | null;
  name: string | null;
  archivedAt: Date | null;
  /** The `active` flag of a channel, route, rule or partner; null for the other kinds. */
  active: boolean | null;
}

/** An item that refers to another (`ConfigUsage`); archived referrers never block. */
export interface ConfigUsageRow {
  kind: ConfigKind;
  id: string;
  code: string | null;
  name: string | null;
  archived: boolean;
}

/**
 * Who refers to what (CR-087 section 3): for each target kind, the kinds whose rows can name it
 * and through which columns. `usages` and the archive refusal both follow this map.
 */
export const REFERENCE_MAP: Record<ConfigKind, readonly { kind: ConfigKind; via: string }[]> = {
  CHANNEL: [{ kind: 'ROUTE', via: 'an inbound or outbound leg' }],
  // SPEC-Q-1076: a partner's acknowledgement leg names an outbound leg of the route.
  ROUTE: [{ kind: 'PARTNER', via: 'attributes.acknowledgement.outboundLegId' }],
  TRANSLATION_RULE: [],
  PARTNER: [
    { kind: 'ROUTE', via: 'a fixed partner of an inbound leg, the partner of an outbound leg' },
    { kind: 'TRANSLATION_RULE', via: 'fromPartnerId, toPartnerId' },
    { kind: 'PARTNER_GROUP', via: 'a member' },
    { kind: 'ENVELOPE_PROFILE', via: 'partnerId' },
  ],
  PARTNER_GROUP: [
    { kind: 'ROUTE', via: 'the group of an outbound leg' },
    { kind: 'TRANSLATION_RULE', via: 'fromGroupId, toGroupId' },
  ],
  ENVELOPE_PROFILE: [{ kind: 'ROUTE', via: 'the envelope profile of an outbound leg' }],
  GRAMMAR: [
    { kind: 'GRAMMAR', via: 'extendsId' },
    { kind: 'MAPPING', via: 'the from or to editype and message type' },
  ],
  MAPPING: [{ kind: 'TRANSLATION_RULE', via: 'mappingId' }],
  // SPEC-Q-1075: a draft or published version whose source names the list's code as a literal.
  CODE_LIST: [{ kind: 'MAPPING', via: 'the source of a draft or published version' }],
};

export interface ArchiveRepository {
  /** The item, or null when the id names nothing the tenant may archive (a shared grammar). */
  get(tx: TenantTx, kind: ConfigKind, id: string): Promise<ConfigItem | null>;
  /** Active and archived items that refer to the item, by kind, code and id. */
  usages(tx: TenantTx, kind: ConfigKind, id: string): Promise<ConfigUsageRow[]>;
  /**
   * Sets `archived_at` (null restores). Archiving a channel, route, rule or partner also sets
   * `active = false`; a restore leaves `active` as it is. A grammar is archived and restored with
   * every version of its message type in the tenant (CR-087 open point 2).
   */
  setArchived(tx: TenantTx, kind: ConfigKind, id: string, at: Date | null): Promise<void>;
  /** Sets `active` of a channel, route, rule or partner; other kinds have no flag. */
  setActive(tx: TenantTx, kind: ConfigKind, id: string, active: boolean): Promise<void>;
  /** True when restoring the item would give two unarchived items one code (or grammar type). */
  restoreCollides(tx: TenantTx, kind: ConfigKind, id: string): Promise<boolean>;
}

type CodedTable =
  | typeof channel
  | typeof route
  | typeof partner
  | typeof partnerGroup
  | typeof mapping
  | typeof codeList;

const CODED: Partial<Record<ConfigKind, CodedTable>> = {
  CHANNEL: channel,
  ROUTE: route,
  PARTNER: partner,
  PARTNER_GROUP: partnerGroup,
  MAPPING: mapping,
  CODE_LIST: codeList,
};

const ruleCode = sql<string>`${translationRule.fromEditype} || '/' || ${translationRule.fromMessageType} || case when ${translationRule.alt} = '' then '' else '/' || ${translationRule.alt} end`;
const grammarCode = sql<string>`${grammar.editype} || '/' || ${grammar.messageType} || '/' || ${grammar.version}`;
const grammarTitle = sql<string | null>`${grammar.body}->>'title'`;

/** Literal forms in which a mapping source names a code list (`ctx.lookup('CODE', ...)`). */
const literalsOf = (code: string) => ["'", '"', '`'].map((q) => `${q}${code}${q}`);

const byUsage = (a: ConfigUsageRow, b: ConfigUsageRow) =>
  CONFIG_KINDS.indexOf(a.kind) - CONFIG_KINDS.indexOf(b.kind) ||
  (a.code ?? '').localeCompare(b.code ?? '', 'en') ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const unique = (rows: ConfigUsageRow[]) => {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const k = `${r.kind}/${r.id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

export function createArchiveRepository(): ArchiveRepository {
  const coded = async (tx: TenantTx, kind: ConfigKind, table: CodedTable, where: SQL) => {
    const rows = await tx
      .select({ id: table.id, code: table.code, name: table.name, at: table.archivedAt })
      .from(table)
      .where(where);
    return rows.map((r) => ({
      kind,
      id: r.id,
      code: r.code,
      name: r.name,
      archived: r.at !== null,
    }));
  };
  const rules = async (tx: TenantTx, where: SQL) =>
    (
      await tx
        .select({ id: translationRule.id, code: ruleCode, at: translationRule.archivedAt })
        .from(translationRule)
        .where(where)
    ).map((r) => ({
      kind: 'TRANSLATION_RULE' as const,
      id: r.id,
      code: r.code,
      name: null,
      archived: r.at !== null,
    }));
  const routesWith = (tx: TenantTx, legs: SQL[]) => coded(tx, 'ROUTE', route, or(...legs) as SQL);
  const inboundOf = (tx: TenantTx, where: SQL) =>
    inArray(route.id, tx.select({ id: routeInbound.routeId }).from(routeInbound).where(where));
  const outboundOf = (tx: TenantTx, where: SQL) =>
    inArray(route.id, tx.select({ id: routeOutbound.routeId }).from(routeOutbound).where(where));

  /** The tenant's versions of a grammar's message type, or null for a shared or unknown id. */
  const grammarFamily = async (tx: TenantTx, id: string) => {
    const [row] = await tx
      .select({ editype: grammar.editype, messageType: grammar.messageType })
      .from(grammar)
      .where(and(eq(grammar.id, id), isNotNull(grammar.tenantId)));
    if (row === undefined) return null;
    return {
      ...row,
      where: and(
        isNotNull(grammar.tenantId),
        eq(grammar.editype, row.editype),
        eq(grammar.messageType, row.messageType),
      ) as SQL,
    };
  };

  const referrers: Record<ConfigKind, (tx: TenantTx, id: string) => Promise<ConfigUsageRow[]>> = {
    CHANNEL: (tx, id) =>
      routesWith(tx, [
        inboundOf(tx, eq(routeInbound.channelId, id)),
        outboundOf(tx, eq(routeOutbound.channelId, id)),
      ]),
    ROUTE: (tx, id) =>
      coded(
        tx,
        'PARTNER',
        partner,
        inArray(
          sql`${partner.attributes}->'acknowledgement'->>'outboundLegId'`,
          tx
            .select({ id: sql`${routeOutbound.id}::text` })
            .from(routeOutbound)
            .where(eq(routeOutbound.routeId, id)),
        ),
      ),
    TRANSLATION_RULE: async () => [],
    PARTNER: async (tx, id) => [
      ...(await routesWith(tx, [
        inboundOf(
          tx,
          or(eq(routeInbound.fixedFromPartnerId, id), eq(routeInbound.fixedToPartnerId, id)) as SQL,
        ),
        outboundOf(tx, eq(routeOutbound.toPartnerId, id)),
      ])),
      ...(await rules(
        tx,
        or(eq(translationRule.fromPartnerId, id), eq(translationRule.toPartnerId, id)) as SQL,
      )),
      ...(await coded(
        tx,
        'PARTNER_GROUP',
        partnerGroup,
        inArray(
          partnerGroup.id,
          tx
            .select({ id: partnerGroupMember.groupId })
            .from(partnerGroupMember)
            .where(eq(partnerGroupMember.partnerId, id)),
        ),
      )),
      ...(
        await tx
          .select({
            id: envelopeProfile.id,
            code: envelopeProfile.editype,
            at: envelopeProfile.archivedAt,
          })
          .from(envelopeProfile)
          .where(eq(envelopeProfile.partnerId, id))
      ).map((r) => ({
        kind: 'ENVELOPE_PROFILE' as const,
        id: r.id,
        code: r.code,
        name: null,
        archived: r.at !== null,
      })),
    ],
    PARTNER_GROUP: async (tx, id) => [
      ...(await routesWith(tx, [outboundOf(tx, eq(routeOutbound.toGroupId, id))])),
      ...(await rules(
        tx,
        or(eq(translationRule.fromGroupId, id), eq(translationRule.toGroupId, id)) as SQL,
      )),
    ],
    ENVELOPE_PROFILE: (tx, id) =>
      routesWith(tx, [outboundOf(tx, eq(routeOutbound.envelopeProfileId, id))]),
    GRAMMAR: async (tx, id) => {
      const family = await grammarFamily(tx, id);
      if (family === null) return [];
      const extending = await tx
        .select({
          id: grammar.id,
          code: grammarCode,
          name: grammarTitle,
          at: grammar.archivedAt,
        })
        .from(grammar)
        .where(
          and(
            isNotNull(grammar.tenantId),
            or(ne(grammar.editype, family.editype), ne(grammar.messageType, family.messageType)),
            inArray(
              grammar.extendsId,
              tx.select({ id: grammar.id }).from(grammar).where(family.where),
            ),
          ),
        );
      return [
        ...extending.map((r) => ({
          kind: 'GRAMMAR' as const,
          id: r.id,
          code: r.code,
          name: r.name,
          archived: r.at !== null,
        })),
        ...(await coded(
          tx,
          'MAPPING',
          mapping,
          or(
            and(
              eq(mapping.fromEditype, family.editype),
              eq(mapping.fromMessageType, family.messageType),
            ),
            and(
              eq(mapping.toEditype, family.editype),
              eq(mapping.toMessageType, family.messageType),
            ),
          ) as SQL,
        )),
      ];
    },
    MAPPING: (tx, id) => rules(tx, eq(translationRule.mappingId, id)),
    CODE_LIST: async (tx, id) => {
      const [list] = await tx
        .select({ code: codeList.code })
        .from(codeList)
        .where(eq(codeList.id, id));
      if (list === undefined) return [];
      const names = literalsOf(list.code).map(
        (literal) => sql`strpos(${mappingVersion.source}, ${literal}) > 0`,
      );
      return coded(
        tx,
        'MAPPING',
        mapping,
        inArray(
          mapping.id,
          tx
            .select({ id: mappingVersion.mappingId })
            .from(mappingVersion)
            .where(or(...names) as SQL),
        ),
      );
    },
  };

  /** Code, name and archive time of an item, or null. */
  const describe = async (
    tx: TenantTx,
    kind: ConfigKind,
    id: string,
  ): Promise<Pick<ConfigItem, 'code' | 'name' | 'archivedAt'> | null> => {
    const table = CODED[kind];
    const select = async (
      query: Promise<{ code: string | null; name: string | null; at: Date | null }[]>,
    ) => {
      const [row] = await query;
      return row ? { code: row.code, name: row.name, archivedAt: row.at } : null;
    };
    if (table !== undefined) {
      return select(
        tx
          .select({ code: table.code, name: table.name, at: table.archivedAt })
          .from(table)
          .where(eq(table.id, id)),
      );
    }
    if (kind === 'TRANSLATION_RULE') {
      return select(
        tx
          .select({ code: ruleCode, name: sql<null>`null`, at: translationRule.archivedAt })
          .from(translationRule)
          .where(eq(translationRule.id, id)),
      );
    }
    if (kind === 'ENVELOPE_PROFILE') {
      return select(
        tx
          .select({
            code: envelopeProfile.editype,
            name: sql<null>`null`,
            at: envelopeProfile.archivedAt,
          })
          .from(envelopeProfile)
          .where(eq(envelopeProfile.id, id)),
      );
    }
    // GRAMMAR: only the tenant's own; RLS lets no session write a shared pack (Q-004).
    return select(
      tx
        .select({ code: grammarCode, name: grammarTitle, at: grammar.archivedAt })
        .from(grammar)
        .where(and(eq(grammar.id, id), isNotNull(grammar.tenantId))),
    );
  };
  const flagged = (kind: ConfigKind) =>
    kind === 'CHANNEL'
      ? channel
      : kind === 'ROUTE'
        ? route
        : kind === 'PARTNER'
          ? partner
          : kind === 'TRANSLATION_RULE'
            ? translationRule
            : null;
  const activeOf = async (tx: TenantTx, kind: ConfigKind, id: string) => {
    const table = flagged(kind);
    if (table === null) return null;
    const [row] = await tx.select({ active: table.active }).from(table).where(eq(table.id, id));
    return row?.active ?? null;
  };

  return {
    async get(tx, kind, id) {
      if (!idSchema.safeParse(id).success) return null;
      const item = await describe(tx, kind, id);
      if (item === null) return null;
      return { ...item, kind, id, active: await activeOf(tx, kind, id) };
    },
    async usages(tx, kind, id) {
      if (!idSchema.safeParse(id).success) return [];
      return unique(await referrers[kind](tx, id)).sort(byUsage);
    },
    async setArchived(tx, kind, id, at) {
      const off = at !== null && DEACTIVATED_ON_ARCHIVE.includes(kind) ? { active: false } : {};
      switch (kind) {
        case 'TRANSLATION_RULE':
          await tx
            .update(translationRule)
            .set({ archivedAt: at, ...off })
            .where(eq(translationRule.id, id));
          return;
        case 'ENVELOPE_PROFILE':
          await tx
            .update(envelopeProfile)
            .set({ archivedAt: at })
            .where(eq(envelopeProfile.id, id));
          return;
        case 'GRAMMAR': {
          const family = await grammarFamily(tx, id);
          if (family !== null) {
            await tx.update(grammar).set({ archivedAt: at }).where(family.where);
          }
          return;
        }
        case 'CHANNEL':
          await tx
            .update(channel)
            .set({ archivedAt: at, ...off })
            .where(eq(channel.id, id));
          return;
        case 'ROUTE':
          await tx
            .update(route)
            .set({ archivedAt: at, ...off })
            .where(eq(route.id, id));
          return;
        case 'PARTNER':
          await tx
            .update(partner)
            .set({ archivedAt: at, ...off })
            .where(eq(partner.id, id));
          return;
        case 'PARTNER_GROUP':
          await tx.update(partnerGroup).set({ archivedAt: at }).where(eq(partnerGroup.id, id));
          return;
        case 'MAPPING':
          await tx.update(mapping).set({ archivedAt: at }).where(eq(mapping.id, id));
          return;
        case 'CODE_LIST':
          await tx.update(codeList).set({ archivedAt: at }).where(eq(codeList.id, id));
          return;
      }
    },
    async setActive(tx, kind, id, active) {
      const table = flagged(kind);
      if (table !== null) await tx.update(table).set({ active }).where(eq(table.id, id));
    },
    async restoreCollides(tx, kind, id) {
      if (kind === 'GRAMMAR') {
        const family = await grammarFamily(tx, id);
        if (family === null) return false;
        const found = await tx
          .select({ id: grammar.id })
          .from(grammar)
          .where(and(family.where, isNull(grammar.archivedAt)))
          .limit(1);
        return found.length > 0;
      }
      const table = CODED[kind];
      if (table === undefined) return false;
      const [own] = await tx.select({ code: table.code }).from(table).where(eq(table.id, id));
      if (own === undefined) return false;
      const found = await tx
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.code, own.code), ne(table.id, id), isNull(table.archivedAt)))
        .limit(1);
      return found.length > 0;
    },
  };
}
