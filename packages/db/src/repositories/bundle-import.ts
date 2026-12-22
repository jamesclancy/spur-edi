import { SpurError } from '@spur/domain';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  channel,
  codeList,
  codeListEntry,
  envelopeProfile,
  grammar,
  mapping,
  mappingVersion,
  partner,
  partnerGroup,
  partnerGroupMember,
  partnerIdentifier,
  route,
  routeInbound,
  routeOutbound,
  translationRule,
} from '../../schema/index.ts';
import { insertValidated, updateValidated } from '../jsonb.ts';
import type { TenantTx } from '../tenant.ts';
import {
  BUNDLE_ENTITY_TYPES,
  type BundleEntities,
  type BundleEntityType,
  type BundleIds,
  settingsImage,
  withStoredSecrets,
} from './bundles.ts';

// Config bundle import (WP-522 part 2, Q-076): the entity schemas of an uploaded bundle and the
// writes of an import diff. Every call runs in the caller's `withTenant` transaction, so
// row-level security keeps it to that tenant (REQ-SEC-001).

const text = z.string();
const nullableText = z.string().nullable();
const json = z.unknown();
const code = z.string().min(1);

const partnerSchema = z.strictObject({
  code,
  name: text,
  isSelf: z.boolean(),
  active: z.boolean(),
  ackSlaMinutes: z.number().int(),
  attributes: json,
  identifiers: z.array(z.strictObject({ standard: text, qualifier: text, value: text })),
});
const partnerGroupSchema = z.strictObject({ code, name: text, members: z.array(text) });
const envelopeProfileSchema = z.strictObject({
  code,
  partner: nullableText,
  editype: text,
  settings: json,
});
const channelSchema = z.strictObject({
  code,
  name: text,
  direction: text,
  type: text,
  settings: json,
  scheduleCron: nullableText,
  timezone: text,
  filenameTemplate: nullableText,
  archive: z.boolean(),
  active: z.boolean(),
});
const routeSchema = z.strictObject({
  code,
  name: text,
  mode: text,
  active: z.boolean(),
  settings: json,
  inbound: z.array(
    z.strictObject({
      seq: z.number().int(),
      channel: text,
      editype: text,
      messageType: nullableText,
      fixedFromPartner: nullableText,
      fixedToPartner: nullableText,
      unknownPartnerPolicy: text,
    }),
  ),
  outbound: z.array(
    z.strictObject({
      seq: z.number().int(),
      channel: text,
      editype: nullableText,
      messageType: nullableText,
      toPartner: nullableText,
      toGroup: nullableText,
      testIndicator: nullableText,
      envelopeProfile: nullableText,
      mergePolicy: json,
    }),
  ),
});
const ruleSchema = z.strictObject({
  code,
  fromEditype: text,
  fromMessageType: text,
  alt: text,
  fromPartner: nullableText,
  fromGroup: nullableText,
  toPartner: nullableText,
  toGroup: nullableText,
  mapping: text,
  pinnedVersion: z.number().int().nullable(),
  priority: z.number().int(),
  active: z.boolean(),
});
const grammarRefSchema = z.strictObject({
  shared: z.boolean(),
  editype: text,
  messageType: text,
  version: z.number().int(),
});
const grammarSchema = z.strictObject({
  code,
  editype: text,
  messageType: text,
  version: z.number().int(),
  status: text,
  extends: grammarRefSchema.nullable(),
  body: json,
  checksum: text,
});
const versionSchema = z.strictObject({
  version: z.number().int().positive(),
  source: text,
  compiledJs: nullableText,
  sourceMap: nullableText,
  sdkVersion: text,
  sourceHash: text,
  notes: nullableText,
});
const mappingSchema = z.strictObject({
  code,
  name: text,
  fromEditype: text,
  fromMessageType: text,
  toEditype: text,
  toMessageType: text,
  currentVersion: z.number().int().nullable(),
  versions: z.array(versionSchema),
  // Metadata only; never imported (SPEC-Q-217).
  testCases: z.array(z.strictObject({ name: text, ctxFixture: json })).optional(),
});
const codeListSchema = z.strictObject({
  code,
  name: text,
  columns: z.array(text),
  entries: z.array(z.strictObject({ key: text, values: json })),
});

const ENTITY_SCHEMAS = {
  partners: partnerSchema,
  partnerGroups: partnerGroupSchema,
  envelopeProfiles: envelopeProfileSchema,
  channels: channelSchema,
  routes: routeSchema,
  rules: ruleSchema,
  grammars: grammarSchema,
  mappings: mappingSchema,
  codeLists: codeListSchema,
} satisfies Record<BundleEntityType, z.ZodType>;

/** A derived code (SPEC-Q-215) without its `~n` suffix. */
const baseCode = (c: string) => c.replace(/~\d+$/, '');
const star = (c: string | null) => c ?? '*';

/** The natural key each derived code must equal, so a re-export gives the same code. */
const derivedCode: Partial<Record<BundleEntityType, (e: Record<string, unknown>) => string>> = {
  // SPEC-Q-215: envelope profiles, rules and grammars are keyed by their natural key.
  envelopeProfiles: (e) => `${star(e.partner as string | null)}/${e.editype as string}`,
  rules: (e) =>
    [e.fromEditype, e.fromMessageType, e.alt, e.fromPartner, e.fromGroup, e.toPartner, e.toGroup]
      .map((v) => star(v as string | null))
      .join('/'),
  grammars: (e) => `${e.editype as string}/${e.messageType as string}/${e.version as number}`,
};

/**
 * Checks every entity of an uploaded bundle against the export shape (strict: an unknown field,
 * such as a `secretRef`, is refused) and its derived code. Settings lose any secret key, so an
 * import never takes a secret from a bundle (REQ-SEC-003). Throws CONFIG_INVALID.
 */
export function parseBundleEntities(content: Record<BundleEntityType, unknown>): BundleEntities {
  const out = {} as BundleEntities;
  for (const type of BUNDLE_ENTITY_TYPES) {
    const parsed = z.array(ENTITY_SCHEMAS[type]).safeParse(content[type]);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new SpurError('CONFIG_INVALID', `Invalid ${type} entry in the bundle`, {
        details: { type, path: issue?.path.map(String) ?? [] },
      });
    }
    const entities = parsed.data.map((entity) => {
      const e = entity as Record<string, unknown> & { code: string };
      const derive = derivedCode[type];
      const base = type === 'grammars' ? e.code : baseCode(e.code);
      if (derive !== undefined && derive(e) !== base) {
        throw new SpurError('CONFIG_INVALID', `${type} entry ${e.code} has the wrong code`);
      }
      return cleanSecrets(type, e);
    });
    out[type] = entities;
  }
  return out;
}

function cleanSecrets(type: BundleEntityType, e: Record<string, unknown> & { code: string }) {
  if (type === 'channels' || type === 'envelopeProfiles') {
    return { ...e, settings: settingsImage(e.settings) };
  }
  if (type === 'routes') {
    const r = e as z.infer<typeof routeSchema>;
    return {
      ...r,
      settings: settingsImage(r.settings),
      outbound: r.outbound.map((l) => ({ ...l, mergePolicy: settingsImage(l.mergePolicy) })),
    };
  }
  return e;
}

/** One change of an import diff, as the repository applies it. */
export interface ImportChange {
  type: BundleEntityType;
  code: string;
  action: 'create' | 'update' | 'delete';
  /** The entity as it is after the import; null for a delete. */
  after: Record<string, unknown> | null;
}

/** An applied change and the row it wrote, for the audit log. */
export interface AppliedChange extends ImportChange {
  table: string;
  entityId: string;
}

export interface ApplyOptions {
  /** The importing user, recorded as `created_by` of imported mapping versions. */
  actorId: string;
  now: Date;
  newId: () => string;
}

const TABLES: Record<BundleEntityType, string> = {
  partners: 'partner',
  partnerGroups: 'partner_group',
  envelopeProfiles: 'envelope_profile',
  channels: 'channel',
  routes: 'route',
  rules: 'translation_rule',
  grammars: 'grammar',
  mappings: 'mapping',
  codeLists: 'code_list',
};

/** Write order: every entity after the ones it references. */
const APPLY_ORDER: readonly BundleEntityType[] = [
  'partners',
  'partnerGroups',
  'envelopeProfiles',
  'channels',
  'grammars',
  'codeLists',
  'mappings',
  'rules',
  'routes',
];

const unknownRef = (owner: string, kind: string, ref: string): never => {
  throw new SpurError(
    'CONFIG_INVALID',
    `${owner} names ${kind} ${ref}, which is neither in the bundle nor in this tenant`,
  );
};

/**
 * Applies an import diff in the caller's tenant transaction (Q-076 point 2). Entities are
 * matched by code through `ids` (from `readConfig`); references are resolved by code after
 * earlier writes. A delete sets `active = false` (Q-074). Channel secrets and settings
 * secret keys stay as the target has them. Throws CONFIG_INVALID for a reference that resolves
 * nowhere or a mapping version number held by a draft; the caller's transaction then rolls back.
 */
export async function applyConfigImport(
  tx: TenantTx,
  tenantId: string,
  ids: BundleIds,
  changes: readonly ImportChange[],
  options: ApplyOptions,
): Promise<AppliedChange[]> {
  const t = tenantId.toLowerCase();
  const applied: AppliedChange[] = [];
  const idOf = (type: BundleEntityType, c: string) => ids[type].get(c);
  const ref = (type: BundleEntityType, owner: string, kind: string, c: string | null) => {
    if (c === null) return null;
    return idOf(type, c) ?? unknownRef(owner, kind, c);
  };
  // One query at a time: the transaction holds a single connection.
  const versionRows = await tx
    .select({
      id: mappingVersion.id,
      mappingId: mappingVersion.mappingId,
      version: mappingVersion.version,
      status: mappingVersion.status,
    })
    .from(mappingVersion);
  const grammarRows = await tx
    .select({
      id: grammar.id,
      tenantId: grammar.tenantId,
      editype: grammar.editype,
      messageType: grammar.messageType,
      version: grammar.version,
    })
    .from(grammar);

  const ordered = APPLY_ORDER.flatMap((type) => changes.filter((c) => c.type === type));
  const pendingExtends: { id: string; code: string; ref: z.infer<typeof grammarRefSchema> }[] = [];

  for (const change of ordered) {
    const { type, code: c } = change;
    const owner = `${type} ${c}`;
    let id = idOf(type, c);
    if (change.action === 'delete') {
      if (id === undefined) continue;
      await deactivate(tx, type, id);
      applied.push({ ...change, table: TABLES[type], entityId: id });
      continue;
    }
    const isNew = id === undefined;
    if (id === undefined) {
      id = options.newId();
      ids[type].set(c, id);
    }
    const after = change.after ?? {};
    try {
      switch (type) {
        case 'partners': {
          const p = partnerSchema.parse(after);
          const row = {
            code: p.code,
            name: p.name,
            isSelf: p.isSelf,
            active: p.active,
            ackSlaMinutes: p.ackSlaMinutes,
            attributes: p.attributes,
          };
          if (isNew) await insertValidated(tx, partner, { id, tenantId: t, ...row });
          else {
            await updateValidated(tx, partner, row, eq(partner.id, id));
            await tx.delete(partnerIdentifier).where(eq(partnerIdentifier.partnerId, id));
          }
          break;
        }
        case 'partnerGroups': {
          const g = partnerGroupSchema.parse(after);
          const row = { code: baseCode(g.code), name: g.name };
          if (isNew) await tx.insert(partnerGroup).values({ id, tenantId: t, ...row });
          else {
            await tx.update(partnerGroup).set(row).where(eq(partnerGroup.id, id));
            await tx.delete(partnerGroupMember).where(eq(partnerGroupMember.groupId, id));
          }
          const members = g.members.map((m) => ref('partners', owner, 'partner', m) as string);
          if (members.length > 0) {
            await tx
              .insert(partnerGroupMember)
              .values(members.map((partnerId) => ({ tenantId: t, groupId: id, partnerId })));
          }
          break;
        }
        case 'envelopeProfiles': {
          const e = envelopeProfileSchema.parse(after);
          const partnerId = ref('partners', owner, 'partner', e.partner);
          if (isNew) {
            await insertValidated(tx, envelopeProfile, {
              id,
              tenantId: t,
              partnerId,
              editype: e.editype,
              settings: e.settings,
            });
          } else {
            const [stored] = await tx
              .select({ settings: envelopeProfile.settings })
              .from(envelopeProfile)
              .where(eq(envelopeProfile.id, id));
            await updateValidated(
              tx,
              envelopeProfile,
              {
                partnerId,
                editype: e.editype,
                settings: withStoredSecrets(e.settings, stored?.settings),
              },
              eq(envelopeProfile.id, id),
            );
          }
          break;
        }
        case 'channels': {
          const { code: chCode, ...rest } = channelSchema.parse(after);
          if (isNew) {
            // REQ-SEC-003: a new channel has no secret until one is set in this tenant.
            await insertValidated(tx, channel, { id, tenantId: t, code: chCode, ...rest });
          } else {
            const [stored] = await tx
              .select({ settings: channel.settings })
              .from(channel)
              .where(eq(channel.id, id));
            // `secret_ref` is never written: the target keeps its own (Q-076 point 1).
            await updateValidated(
              tx,
              channel,
              {
                code: chCode,
                ...rest,
                settings: withStoredSecrets(rest.settings, stored?.settings),
              },
              eq(channel.id, id),
            );
          }
          break;
        }
        case 'grammars': {
          const g = grammarSchema.parse(after);
          const row = {
            editype: g.editype,
            messageType: g.messageType,
            version: g.version,
            status: g.status,
            body: g.body,
            checksum: g.checksum,
            extendsId: null,
          };
          if (isNew) {
            await insertValidated(tx, grammar, { id, tenantId: t, ...row });
            grammarRows.push({ id, tenantId: t, ...row });
          } else await updateValidated(tx, grammar, row, eq(grammar.id, id));
          if (g.extends !== null) pendingExtends.push({ id, code: c, ref: g.extends });
          break;
        }
        case 'codeLists': {
          const l = codeListSchema.parse(after);
          const row = { code: l.code, name: l.name, columns: l.columns, updatedAt: options.now };
          if (isNew) await tx.insert(codeList).values({ id, tenantId: t, ...row });
          else {
            await tx.update(codeList).set(row).where(eq(codeList.id, id));
            await tx.delete(codeListEntry).where(eq(codeListEntry.listId, id));
          }
          if (l.entries.length > 0) {
            await insertValidated(
              tx,
              codeListEntry,
              l.entries.map((e) => ({ tenantId: t, listId: id, key: e.key, values: e.values })),
            );
          }
          break;
        }
        case 'mappings': {
          const m = mappingSchema.parse(after);
          const row = {
            code: m.code,
            name: m.name,
            fromEditype: m.fromEditype,
            fromMessageType: m.fromMessageType,
            toEditype: m.toEditype,
            toMessageType: m.toMessageType,
          };
          if (isNew) await tx.insert(mapping).values({ id, tenantId: t, ...row });
          else await tx.update(mapping).set(row).where(eq(mapping.id, id));
          const mappingId = id;
          for (const v of m.versions) {
            const have = versionRows.find(
              (r) => r.mappingId === mappingId && r.version === v.version,
            );
            if (have?.status === 'published') continue;
            if (have !== undefined) {
              throw new SpurError(
                'CONFIG_INVALID',
                `${owner} version ${v.version} is a ${have.status} version in this tenant`,
              );
            }
            const versionId = options.newId();
            await tx.insert(mappingVersion).values({
              id: versionId,
              tenantId: t,
              mappingId,
              ...v,
              status: 'published',
              createdBy: options.actorId,
              createdAt: options.now,
            });
            versionRows.push({ id: versionId, mappingId, version: v.version, status: 'published' });
          }
          const current =
            m.currentVersion === null
              ? null
              : versionRows.find(
                  (r) =>
                    r.mappingId === mappingId &&
                    r.version === m.currentVersion &&
                    r.status === 'published',
                )?.id;
          if (current === undefined) unknownRef(owner, 'version', String(m.currentVersion));
          await tx
            .update(mapping)
            .set({ currentVersionId: current ?? null })
            .where(eq(mapping.id, mappingId));
          break;
        }
        case 'rules': {
          const r = ruleSchema.parse(after);
          const mappingId = ref('mappings', owner, 'mapping', r.mapping) as string;
          const pinned =
            r.pinnedVersion === null
              ? null
              : (versionRows.find(
                  (v) =>
                    v.mappingId === mappingId &&
                    v.version === r.pinnedVersion &&
                    v.status === 'published',
                )?.id ?? unknownRef(owner, 'mapping version', `${r.mapping}/${r.pinnedVersion}`));
          const row = {
            fromEditype: r.fromEditype,
            fromMessageType: r.fromMessageType,
            alt: r.alt,
            fromPartnerId: ref('partners', owner, 'partner', r.fromPartner),
            fromGroupId: ref('partnerGroups', owner, 'partner group', r.fromGroup),
            toPartnerId: ref('partners', owner, 'partner', r.toPartner),
            toGroupId: ref('partnerGroups', owner, 'partner group', r.toGroup),
            mappingId,
            pinnedVersionId: pinned,
            priority: r.priority,
            active: r.active,
          };
          if (isNew) await tx.insert(translationRule).values({ id, tenantId: t, ...row });
          else await tx.update(translationRule).set(row).where(eq(translationRule.id, id));
          break;
        }
        case 'routes': {
          const r = routeSchema.parse(after);
          if (isNew) {
            await insertValidated(tx, route, {
              id,
              tenantId: t,
              code: r.code,
              name: r.name,
              mode: r.mode,
              active: r.active,
              settings: r.settings,
            });
          } else {
            const [stored] = await tx
              .select({ settings: route.settings })
              .from(route)
              .where(eq(route.id, id));
            await updateValidated(
              tx,
              route,
              {
                code: r.code,
                name: r.name,
                mode: r.mode,
                active: r.active,
                settings: withStoredSecrets(r.settings, stored?.settings),
              },
              eq(route.id, id),
            );
          }
          await writeLegs(tx, t, id, r, owner, ref, options, !isNew);
          break;
        }
      }
    } catch (error) {
      throw withOwner(owner, error);
    }
    applied.push({ ...change, table: TABLES[type], entityId: id });
  }

  // Partner identifiers after every partner is written: one may move between partners.
  for (const change of ordered.filter((x) => x.type === 'partners' && x.action !== 'delete')) {
    const p = partnerSchema.parse(change.after);
    const partnerId = ids.partners.get(change.code) as string;
    if (p.identifiers.length > 0) {
      await tx
        .insert(partnerIdentifier)
        .values(p.identifiers.map((i) => ({ id: options.newId(), tenantId: t, partnerId, ...i })));
    }
  }
  // Grammar `extends` after every grammar exists (one may extend another of the bundle).
  for (const { id, code: c, ref: g } of pendingExtends) {
    const target = grammarRows.find(
      (r) =>
        (g.shared ? r.tenantId === null : r.tenantId === t) &&
        r.editype === g.editype &&
        r.messageType === g.messageType &&
        r.version === g.version,
    );
    if (target === undefined) {
      unknownRef(`grammars ${c}`, 'grammar', `${g.editype}/${g.messageType}/${g.version}`);
    }
    await tx
      .update(grammar)
      .set({ extendsId: target?.id ?? null })
      .where(eq(grammar.id, id));
  }
  return applied;
}

/** A write error that names the bundle entity it came from (no payload content). */
function withOwner(owner: string, error: unknown): unknown {
  if (!(error instanceof SpurError) || error.code !== 'CONFIG_INVALID') return error;
  if (error.message.startsWith(owner)) return error;
  return new SpurError('CONFIG_INVALID', `${owner}: ${error.message}`, {
    details: error.details,
    cause: error,
  });
}

async function deactivate(tx: TenantTx, type: BundleEntityType, id: string) {
  if (type === 'partners')
    await tx.update(partner).set({ active: false }).where(eq(partner.id, id));
  else if (type === 'channels') {
    await tx.update(channel).set({ active: false }).where(eq(channel.id, id));
  } else if (type === 'routes') {
    await tx.update(route).set({ active: false }).where(eq(route.id, id));
  } else if (type === 'rules') {
    await tx.update(translationRule).set({ active: false }).where(eq(translationRule.id, id));
  } else {
    throw new SpurError('INTERNAL', `A ${type} entity cannot be deleted by an import`);
  }
}

async function writeLegs(
  tx: TenantTx,
  t: string,
  routeId: string,
  r: z.infer<typeof routeSchema>,
  owner: string,
  ref: (type: BundleEntityType, owner: string, kind: string, c: string | null) => string | null,
  options: ApplyOptions,
  replace: boolean,
) {
  // A replaced outbound leg keeps the secret keys of the stored leg with the same `seq`.
  const storedPolicy = new Map<number, unknown>();
  if (replace) {
    const stored = await tx
      .select({ seq: routeOutbound.seq, mergePolicy: routeOutbound.mergePolicy })
      .from(routeOutbound)
      .where(eq(routeOutbound.routeId, routeId));
    for (const leg of stored) storedPolicy.set(leg.seq, leg.mergePolicy);
    await tx.delete(routeInbound).where(eq(routeInbound.routeId, routeId));
    await tx.delete(routeOutbound).where(eq(routeOutbound.routeId, routeId));
  }
  if (r.inbound.length > 0) {
    await tx.insert(routeInbound).values(
      r.inbound.map((l) => ({
        id: options.newId(),
        tenantId: t,
        routeId,
        seq: l.seq,
        channelId: ref('channels', owner, 'channel', l.channel) as string,
        editype: l.editype,
        messageType: l.messageType,
        fixedFromPartnerId: ref('partners', owner, 'partner', l.fixedFromPartner),
        fixedToPartnerId: ref('partners', owner, 'partner', l.fixedToPartner),
        unknownPartnerPolicy: l.unknownPartnerPolicy,
      })),
    );
  }
  if (r.outbound.length > 0) {
    await insertValidated(
      tx,
      routeOutbound,
      r.outbound.map((l) => ({
        id: options.newId(),
        tenantId: t,
        routeId,
        seq: l.seq,
        channelId: ref('channels', owner, 'channel', l.channel) as string,
        editype: l.editype,
        messageType: l.messageType,
        toPartnerId: ref('partners', owner, 'partner', l.toPartner),
        toGroupId: ref('partnerGroups', owner, 'partner group', l.toGroup),
        testIndicator: l.testIndicator,
        envelopeProfileId: ref('envelopeProfiles', owner, 'envelope profile', l.envelopeProfile),
        mergePolicy: withStoredSecrets(l.mergePolicy, storedPolicy.get(l.seq)),
      })),
    );
  }
}
