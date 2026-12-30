import { createHash } from 'node:crypto';
import {
  channelTypeSchema,
  directionSchema,
  editypeSchema,
  SpurError,
  unknownPartnerPolicySchema,
} from '@spur/domain';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  channel,
  codeList,
  codeListEntry,
  envelopeProfile,
  GRAMMAR_STATUSES,
  grammar,
  mapping,
  mappingTestCase,
  mappingVersion,
  partner,
  partnerGroup,
  partnerGroupMember,
  partnerIdentifier,
  ROUTE_MODES,
  route,
  routeInbound,
  routeOutbound,
  translationRule,
} from '../../schema/index.ts';
import { insertValidated, updateValidated } from '../jsonb.ts';
import type { TenantTx } from '../tenant.ts';
import { type ConfigKind, createArchiveRepository } from './archive.ts';
import {
  ackLegIdOf,
  acknowledgementOf,
  BUNDLE_ENTITY_TYPES,
  type BundleEntities,
  type BundleEntityType,
  type BundleIds,
  type PortableLeg,
  settingsImage,
  withStoredSecrets,
} from './bundles.ts';

// Config bundle import (WP-522 part 2, Q-076): the entity schemas of an uploaded bundle and the
// writes of an import diff. Every call runs in the caller's `withTenant` transaction, so
// row-level security keeps it to that tenant (REQ-SEC-001).

// Every field with a database rule is checked here, so bundle content never reaches Postgres
// as a CHECK, range or uniqueness violation (Q-217 point 5).
const text = z.string().refine((v) => !v.includes('\u0000'), 'Text must not contain NUL');
const nullableText = text.nullable();
const json = z
  .unknown()
  .refine((v) => !(JSON.stringify(v) ?? '').includes('\\u0000'), 'JSON must not contain NUL');
const code = text.pipe(z.string().min(1));
/** A Postgres `integer`. */
const int = z.number().int().min(-2147483648).max(2147483647);
const editype = editypeSchema;
const unique =
  <T>(key: (item: T) => string, what: string) =>
  (items: T[], ctx: z.RefinementCtx) => {
    const seen = new Set<string>();
    for (const item of items) {
      const k = key(item);
      if (seen.has(k)) ctx.addIssue({ code: 'custom', message: `Repeated ${what} ${k}` });
      seen.add(k);
    }
  };

/** WP-522b: the acknowledgement leg as a bundle names it. */
const portableLegSchema = z.strictObject({ route: code, seq: int.positive() });

const partnerSchema = z
  .strictObject({
    code,
    name: text,
    isSelf: z.boolean(),
    active: z.boolean(),
    // CR-032: null uses the tenant default; 0 or less, accepted before the change, is read as null.
    ackSlaMinutes: int.nullable().transform((v) => (v !== null && v <= 0 ? null : v)),
    attributes: json,
    identifiers: z
      .array(z.strictObject({ standard: text, qualifier: text, value: text }))
      .superRefine(unique((i) => `${i.standard}/${i.qualifier}/${i.value}`, 'identifier')),
  })
  .superRefine((p, ctx) => {
    // WP-522b, Q-338: a leg id belongs to the exporting tenant and cannot be resolved here.
    const ack = acknowledgementOf(p.attributes);
    if (ack === undefined) return;
    const path = ['attributes', 'acknowledgement'];
    if ('outboundLegId' in ack) {
      ctx.addIssue({
        code: 'custom',
        path: [...path, 'outboundLegId'],
        message: `partners ${p.code} names its acknowledgement leg by id; a bundle names it by route code and seq (outboundLeg)`,
      });
    }
    if ('outboundLeg' in ack && !portableLegSchema.safeParse(ack.outboundLeg).success) {
      ctx.addIssue({
        code: 'custom',
        path: [...path, 'outboundLeg'],
        message: `partners ${p.code} has an acknowledgement leg that is not { route: <route code>, seq: <positive integer> }`,
      });
    }
  });

/** Partner attributes without the bundle's `acknowledgement.outboundLeg`, and that leg. */
function splitAckLeg(attributes: unknown): { attributes: unknown; leg: PortableLeg | undefined } {
  const ack = acknowledgementOf(attributes);
  if (ack === undefined || !('outboundLeg' in ack)) return { attributes, leg: undefined };
  const { outboundLeg, ...rest } = ack;
  return {
    attributes: { ...(attributes as Record<string, unknown>), acknowledgement: rest },
    leg: portableLegSchema.parse(outboundLeg),
  };
}

/** Partner attributes with `acknowledgement.outboundLegId` set, or removed for undefined. */
function withAckLegId(attributes: unknown, legId: string | undefined): Record<string, unknown> {
  const attrs = attributes as Record<string, unknown>;
  const { outboundLegId: _old, ...ack } = acknowledgementOf(attrs) ?? {};
  return {
    ...attrs,
    acknowledgement: legId === undefined ? ack : { ...ack, outboundLegId: legId },
  };
}
const partnerGroupSchema = z.strictObject({
  code,
  name: text,
  members: z.array(text).superRefine(unique((m) => m, 'member')),
});
const envelopeProfileSchema = z.strictObject({
  code,
  partner: nullableText,
  editype,
  settings: json,
});
const channelSchema = z.strictObject({
  code,
  name: text,
  direction: directionSchema,
  type: channelTypeSchema,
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
  mode: z.enum(ROUTE_MODES),
  active: z.boolean(),
  settings: json,
  inbound: z.array(
    z.strictObject({
      seq: int,
      channel: text,
      editype,
      messageType: nullableText,
      fixedFromPartner: nullableText,
      fixedToPartner: nullableText,
      unknownPartnerPolicy: unknownPartnerPolicySchema,
    }),
  ),
  outbound: z.array(
    z.strictObject({
      seq: int,
      channel: text,
      editype: editype.nullable(),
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
  fromEditype: editype,
  fromMessageType: text,
  alt: text,
  fromPartner: nullableText,
  fromGroup: nullableText,
  toPartner: nullableText,
  toGroup: nullableText,
  mapping: text,
  pinnedVersion: int.nullable(),
  priority: int,
  active: z.boolean(),
});
const grammarRefSchema = z.strictObject({
  shared: z.boolean(),
  editype,
  messageType: text,
  version: int,
});
const grammarSchema = z.strictObject({
  code,
  editype,
  messageType: text,
  version: int,
  status: z.enum(GRAMMAR_STATUSES),
  extends: grammarRefSchema.nullable(),
  body: json,
  checksum: text,
});
const versionSchema = z.strictObject({
  version: int.positive(),
  source: text,
  compiledJs: nullableText,
  sourceMap: nullableText,
  sdkVersion: text,
  sourceHash: text,
  notes: nullableText,
});
/**
 * Standard base64 (RFC 4648 section 4) with padding. Checked with a linear scan rather than one
 * regular expression with nested repetition, as a file may be megabytes long.
 */
const base64 = z
  .string()
  .refine(
    (v) => v.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(v),
    'Test case files are standard base64 with padding',
  );
const testCaseSchema = z
  .strictObject({
    name: text,
    ctxFixture: json,
    input: base64.optional(),
    expected: base64.optional(),
  })
  .refine(
    (c) => (c.input === undefined) === (c.expected === undefined),
    'A test case carries both input and expected, or neither',
  );
const mappingSchema = z.strictObject({
  code,
  name: text,
  fromEditype: editype,
  fromMessageType: text,
  toEditype: editype,
  toMessageType: text,
  currentVersion: int.nullable(),
  versions: z.array(versionSchema).superRefine(unique((v) => String(v.version), 'version')),
  // WP-537, Q-526: one draft version, numbered above every published one. Never exported
  // (SPEC-Q-572); an older bundle has none.
  draft: versionSchema.optional(),
  // Without `input` and `expected`, metadata only and never imported (SPEC-Q-217, Q-217 point 1);
  // with both (WP-537, Q-526), the test case is created where the target has none of its name.
  testCases: z.array(testCaseSchema).optional(),
});
const codeListSchema = z.strictObject({
  code,
  name: text,
  columns: z.array(text),
  entries: z
    .array(z.strictObject({ key: text, values: json }))
    .superRefine(unique((e) => e.key, 'entry key')),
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

/** Limits the API applies to bundle content beyond the database rules. */
export interface BundleLimits {
  /** Largest test case file, decoded, as `saveMappingTestCase` accepts it (WP-537). */
  testFileMaxBytes?: number;
}

/**
 * Checks every entity of an uploaded bundle against the export shape (strict: an unknown field,
 * such as a `secretRef`, is refused) and its derived code. Settings lose any secret key, so an
 * import never takes a secret from a bundle (REQ-SEC-003). Throws CONFIG_INVALID.
 */
export function parseBundleEntities(
  content: Record<BundleEntityType, unknown>,
  limits: BundleLimits = {},
): BundleEntities {
  const out = {} as BundleEntities;
  for (const type of BUNDLE_ENTITY_TYPES) {
    const parsed = z.array(ENTITY_SCHEMAS[type]).safeParse(content[type]);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue?.path.map(String) ?? [];
      throw new SpurError(
        'CONFIG_INVALID',
        `Invalid ${type} entry in the bundle at ${path.join('.')}: ${issue?.message ?? 'invalid'}`,
        { details: { type, path } },
      );
    }
    const entities = parsed.data.map((entity) => {
      const e = entity as Record<string, unknown> & { code: string };
      const derive = derivedCode[type];
      const base = type === 'grammars' ? e.code : baseCode(e.code);
      if (derive !== undefined && derive(e) !== base) {
        throw new SpurError('CONFIG_INVALID', `${type} entry ${e.code} has the wrong code`);
      }
      if (type === 'mappings') checkMapping(e as z.infer<typeof mappingSchema>, limits);
      return cleanSecrets(type, e);
    });
    out[type] = entities;
  }
  // `partner_identifier` is unique per tenant: no two bundle partners may share one.
  const owners = new Map<string, string>();
  for (const p of out.partners as z.infer<typeof partnerSchema>[]) {
    for (const key of p.identifiers.map(identifierKey)) {
      const other = owners.get(key);
      if (other !== undefined) {
        throw new SpurError(
          'CONFIG_INVALID',
          `partners ${p.code} and ${other} share the identifier ${key}`,
        );
      }
      owners.set(key, p.code);
    }
  }
  return out;
}

const identifierKey = (i: { standard: string; qualifier: string; value: string }) =>
  `${i.standard}/${i.qualifier}/${i.value}`;

/**
 * REQ-SCR-001: a published version's `sourceHash` must be the SHA-256 of its `source`, so the
 * source the preview shows is the one the version claims. The check still guards direct callers
 * of the repository; the API compiles every version and draft from its source before calling it
 * and stores that compile, never the bundle's script (WP-538, Q-217 point 8, Q-655).
 */
// WP-537: the draft follows the same rule, is numbered above every published version of the
// bundle, and its test case files are within the API's limit with one name each.
function checkMapping(m: z.infer<typeof mappingSchema>, limits: BundleLimits) {
  const hashOk = (v: { source: string; sourceHash: string }) =>
    createHash('sha256').update(v.source).digest('hex') === v.sourceHash;
  for (const v of m.versions) {
    if (!hashOk(v)) {
      throw new SpurError(
        'CONFIG_INVALID',
        `mappings ${m.code} version ${v.version} has a sourceHash that is not the SHA-256 of its source`,
      );
    }
  }
  if (m.draft !== undefined) {
    if (!hashOk(m.draft)) {
      throw new SpurError(
        'CONFIG_INVALID',
        `mappings ${m.code} draft version ${m.draft.version} has a sourceHash that is not the SHA-256 of its source`,
      );
    }
    const draftVersion = m.draft.version;
    if (m.versions.some((v) => v.version >= draftVersion)) {
      throw new SpurError(
        'CONFIG_INVALID',
        `mappings ${m.code} draft version ${draftVersion} is not above every published version`,
      );
    }
  }
  const named = new Set<string>();
  for (const c of m.testCases ?? []) {
    if (c.input === undefined || c.expected === undefined) continue;
    if (named.has(c.name)) {
      throw new SpurError('CONFIG_INVALID', `mappings ${m.code} repeats the test case ${c.name}`);
    }
    named.add(c.name);
    const max = limits.testFileMaxBytes;
    if (max === undefined) continue;
    for (const [file, b64] of [
      ['input', c.input],
      ['expected', c.expected],
    ] as const) {
      if (decodedLength(b64) > max) {
        throw new SpurError(
          'CONFIG_INVALID',
          `mappings ${m.code} test case ${c.name}: the ${file} file is larger than ${max} bytes`,
        );
      }
    }
  }
}

/** The byte length a checked base64 text decodes to, without decoding it. */
const decodedLength = (b64: string) =>
  (b64.length / 4) * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);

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
  /**
   * WP-537: ids for mappings the import creates, by code, so test files stored before the
   * transaction can be keyed by the mapping id. Others take `newId()`.
   */
  mappingIds?: ReadonlyMap<string, string>;
  /**
   * CR-087, Q-964: codes of archived entities (`readConfig`'s `archived`). An import that writes
   * one restores it; a grammar comes back with every version of its message type.
   */
  archived?: Partial<Record<BundleEntityType, ReadonlySet<string>>>;
}

const ARCHIVE_KIND: Record<BundleEntityType, ConfigKind> = {
  partners: 'PARTNER',
  partnerGroups: 'PARTNER_GROUP',
  envelopeProfiles: 'ENVELOPE_PROFILE',
  channels: 'CHANNEL',
  routes: 'ROUTE',
  rules: 'TRANSLATION_RULE',
  grammars: 'GRAMMAR',
  mappings: 'MAPPING',
  codeLists: 'CODE_LIST',
};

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

  // WP-522b: each partner's acknowledgement leg as route id and `seq` before any write, so a
  // partner whose leg is on a route this import replaces can be re-pointed afterwards.
  const legsBefore = await tx
    .select({ id: routeOutbound.id, routeId: routeOutbound.routeId, seq: routeOutbound.seq })
    .from(routeOutbound);
  const partnersBefore = await tx
    .select({ id: partner.id, code: partner.code, attributes: partner.attributes })
    .from(partner);
  const ackLegsBefore = partnersBefore.flatMap((p) => {
    const legId = ackLegIdOf(p.attributes);
    const leg = legsBefore.find((l) => l.id === legId);
    return leg === undefined ? [] : [{ ...p, routeId: leg.routeId, seq: leg.seq }];
  });
  const pendingAckLegs: {
    partnerId: string;
    code: string;
    attributes: unknown;
    leg: PortableLeg;
  }[] = [];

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
      id = (type === 'mappings' ? options.mappingIds?.get(c) : undefined) ?? options.newId();
      ids[type].set(c, id);
    }
    const after = change.after ?? {};
    try {
      switch (type) {
        case 'partners': {
          const p = partnerSchema.parse(after);
          // WP-522b: the leg is resolved to this tenant's leg id once every route is written.
          const { attributes, leg } = splitAckLeg(p.attributes);
          if (leg !== undefined) pendingAckLegs.push({ partnerId: id, code: c, attributes, leg });
          const row = {
            code: p.code,
            name: p.name,
            isSelf: p.isSelf,
            active: p.active,
            ackSlaMinutes: p.ackSlaMinutes,
            attributes,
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
            // SPEC-Q-217 (point 2): add missing published versions; never change or replace one.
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
      if (!isNew && options.archived?.[type]?.has(c) === true) {
        await createArchiveRepository().setArchived(tx, ARCHIVE_KIND[type], id, null);
      }
    } catch (error) {
      throw withOwner(owner, error);
    }
    applied.push({ ...change, table: TABLES[type], entityId: id });
  }

  // Partner identifiers after every partner is written: one may move between partners. An
  // identifier still held by a partner the import does not write (one deactivated, or left out
  // of a selected bundle) is refused before Postgres sees it (Q-217 point 5).
  const written = ordered.filter((x) => x.type === 'partners' && x.action !== 'delete');
  const writtenIds = new Set(written.map((x) => ids.partners.get(x.code)));
  const codeOfPartner = new Map([...ids.partners].map(([c, pid]) => [pid, c]));
  const kept = new Map<string, string>();
  if (written.length > 0) {
    const stored = await tx
      .select({
        partnerId: partnerIdentifier.partnerId,
        standard: partnerIdentifier.standard,
        qualifier: partnerIdentifier.qualifier,
        value: partnerIdentifier.value,
      })
      .from(partnerIdentifier);
    for (const row of stored) {
      if (!writtenIds.has(row.partnerId)) kept.set(identifierKey(row), row.partnerId);
    }
  }
  for (const change of written) {
    const p = partnerSchema.parse(change.after);
    const partnerId = ids.partners.get(change.code) as string;
    for (const key of p.identifiers.map(identifierKey)) {
      const holder = kept.get(key);
      if (holder !== undefined) {
        throw new SpurError(
          'CONFIG_INVALID',
          `partners ${change.code}: identifier ${key} belongs to partner ${codeOfPartner.get(holder) ?? holder} in this tenant`,
        );
      }
    }
    if (p.identifiers.length > 0) {
      try {
        await tx
          .insert(partnerIdentifier)
          .values(
            p.identifiers.map((x) => ({ id: options.newId(), tenantId: t, partnerId, ...x })),
          );
      } catch (error) {
        throw withOwner(`partners ${change.code}`, error);
      }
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
  await resolveAckLegs(tx, ordered, ids, pendingAckLegs, ackLegsBefore);
  return applied;
}

/**
 * WP-522b, Q-338: after every route is written, each imported partner's `outboundLeg` becomes
 * this tenant's leg id (by route code and `seq`), stored as `outboundLegId`; and every other
 * partner whose leg was on a route the import replaced is re-pointed to the new leg with the same
 * `seq`. Reads only this tenant's rows (row-level security, REQ-SEC-001). Throws CONFIG_INVALID
 * when a leg is missing after the import; the caller's transaction then rolls back.
 */
async function resolveAckLegs(
  tx: TenantTx,
  ordered: readonly ImportChange[],
  ids: BundleIds,
  pending: readonly { partnerId: string; code: string; attributes: unknown; leg: PortableLeg }[],
  before: readonly {
    id: string;
    code: string;
    attributes: unknown;
    routeId: string;
    seq: number;
  }[],
) {
  const written = (type: BundleEntityType) =>
    new Set(
      ordered
        .filter((x) => x.type === type && x.action !== 'delete')
        .map((x) => ids[type].get(x.code)),
    );
  const replacedRoutes = written('routes');
  const writtenPartners = written('partners');
  const repoint = before.filter((p) => !writtenPartners.has(p.id) && replacedRoutes.has(p.routeId));
  if (pending.length === 0 && repoint.length === 0) return;
  const routes = await tx.select({ id: route.id, code: route.code }).from(route);
  const legs = await tx
    .select({ id: routeOutbound.id, routeId: routeOutbound.routeId, seq: routeOutbound.seq })
    .from(routeOutbound);
  const legOf = (routeId: string | undefined, seq: number) =>
    legs.find((l) => l.routeId === routeId && l.seq === seq)?.id;
  const setLeg = (partnerId: string, attributes: unknown, legId: string) =>
    updateValidated(
      tx,
      partner,
      { attributes: withAckLegId(attributes, legId) },
      eq(partner.id, partnerId),
    );

  for (const p of pending) {
    const legId = legOf(routes.find((r) => r.code === p.leg.route)?.id, p.leg.seq);
    if (legId === undefined) {
      throw new SpurError(
        'CONFIG_INVALID',
        `partners ${p.code}: the acknowledgement leg names route ${p.leg.route} seq ${p.leg.seq}, which this tenant does not have after the import`,
        { details: { partner: p.code, route: p.leg.route, seq: p.leg.seq } },
      );
    }
    await setLeg(p.partnerId, p.attributes, legId);
  }
  const deactivated = new Set(
    ordered
      .filter((x) => x.type === 'partners' && x.action === 'delete')
      .map((x) => ids.partners.get(x.code)),
  );
  for (const p of repoint) {
    const legId = legOf(p.routeId, p.seq);
    if (legId === undefined && deactivated.has(p.id)) {
      // SPEC-Q-430: a partner the import deactivates (listed and audited as a delete) has its
      // lost leg cleared rather than left dangling.
      await updateValidated(
        tx,
        partner,
        { attributes: withAckLegId(p.attributes, undefined) },
        eq(partner.id, p.id),
      );
      continue;
    }
    if (legId === undefined) {
      // WP-522c, Q-380: the canonical diff lists every partner outside the bundle whose leg the
      // import drops as an update without the leg, so it is written above and never re-pointed.
      // Reaching this means the changes did not come from that diff: refused, never cleared
      // unlisted.
      const routeCode = routes.find((r) => r.id === p.routeId)?.code ?? p.routeId;
      throw new SpurError(
        'CONFIG_INVALID',
        `partners ${p.code}: its acknowledgement leg, route ${routeCode} seq ${p.seq}, is not on route ${routeCode} after the import; add the partner to the bundle with another leg`,
        { details: { partner: p.code, route: routeCode, seq: p.seq } },
      );
    }
    await setLeg(p.id, p.attributes, legId);
  }
}

/** A write error that names the bundle entity it came from (no payload content). */
function withOwner(owner: string, error: unknown): unknown {
  const sqlState = sqlStateOf(error);
  if (sqlState !== undefined && /^2[23]/.test(sqlState)) {
    // A data or integrity rule the checks above missed: still the bundle's fault, never INTERNAL.
    return new SpurError('CONFIG_INVALID', `${owner}: the value breaks a database rule`, {
      details: { sqlState },
      cause: error,
    });
  }
  if (!(error instanceof SpurError) || error.code !== 'CONFIG_INVALID') return error;
  if (error.message.startsWith(owner)) return error;
  return new SpurError('CONFIG_INVALID', `${owner}: ${error.message}`, {
    details: error.details,
    cause: error,
  });
}

/** The SQLSTATE of a Postgres error, also when a driver wrapper holds it as `cause`. */
function sqlStateOf(error: unknown): string | undefined {
  for (let e = error, depth = 0; e !== null && typeof e === 'object' && depth < 5; depth++) {
    const state = (e as { code?: unknown }).code;
    if (typeof state === 'string' && /^[0-9A-Z]{5}$/.test(state)) return state;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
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

// WP-537 (Q-526, Q-582): a mapping's draft version and test cases with bytes. The import diff
// and the entity writes above see the mapping without them; these functions read the target's
// drafts and test cases for the API to compare, and write the ones the API planned.

/** The fields of a mapping version as a bundle carries it. */
export type BundleMappingVersion = z.infer<typeof versionSchema>;

/** One test case of a bundle with its decoded files. */
export interface BundleTestCaseFiles {
  name: string;
  ctxFixture: unknown;
  input: Uint8Array;
  expected: Uint8Array;
}

/** What a bundle mapping carries beyond the entity: its draft and test cases with files. */
export interface BundleMappingExtras {
  mapping: string;
  draft: BundleMappingVersion | null;
  testCases: BundleTestCaseFiles[];
}

/**
 * Splits checked bundle entities (from `parseBundleEntities`) into the entities the import diff
 * compares, each mapping without its draft and with test case metadata only, and the extras of
 * every mapping that has a draft or test case files, by mapping code. A bundle without either
 * gives back equal entities and no extras.
 */
export function splitMappingExtras(entities: BundleEntities): {
  core: BundleEntities;
  extras: BundleMappingExtras[];
} {
  const extras: BundleMappingExtras[] = [];
  const mappings = (entities.mappings as z.infer<typeof mappingSchema>[]).map((m) => {
    const { draft, testCases, ...rest } = m;
    const files: BundleTestCaseFiles[] = [];
    for (const c of testCases ?? []) {
      if (c.input === undefined || c.expected === undefined) continue;
      files.push({
        name: c.name,
        ctxFixture: c.ctxFixture,
        input: new Uint8Array(Buffer.from(c.input, 'base64')),
        expected: new Uint8Array(Buffer.from(c.expected, 'base64')),
      });
    }
    if (draft !== undefined || files.length > 0) {
      extras.push({ mapping: m.code, draft: draft ?? null, testCases: files });
    }
    if (testCases === undefined) return rest;
    return {
      ...rest,
      testCases: testCases.map((c) => ({ name: c.name, ctxFixture: c.ctxFixture })),
    };
  });
  return { core: { ...entities, mappings }, extras };
}

/** A test case of the target, by mapping code; its files stay in the blob store. */
export interface TargetTestCase {
  mapping: string;
  name: string;
  ctxFixture: unknown;
  inputBlobKey: string;
  expectedBlobKey: string;
}

/** The target's drafts and test cases, by mapping code (WP-537). */
export interface TargetMappingExtras {
  drafts: Map<string, BundleMappingVersion>;
  testCases: TargetTestCase[];
}

/** Reads the tenant's mapping drafts and test cases in the caller's tenant transaction. */
export async function readMappingExtras(tx: TenantTx): Promise<TargetMappingExtras> {
  const mappings = await tx.select({ id: mapping.id, code: mapping.code }).from(mapping);
  const codeOf = new Map(mappings.map((m) => [m.id, m.code]));
  const drafts = await tx
    .select({
      mappingId: mappingVersion.mappingId,
      version: mappingVersion.version,
      source: mappingVersion.source,
      compiledJs: mappingVersion.compiledJs,
      sourceMap: mappingVersion.sourceMap,
      sdkVersion: mappingVersion.sdkVersion,
      sourceHash: mappingVersion.sourceHash,
      notes: mappingVersion.notes,
    })
    .from(mappingVersion)
    .where(eq(mappingVersion.status, 'draft'));
  const cases = await tx
    .select({
      mappingId: mappingTestCase.mappingId,
      name: mappingTestCase.name,
      ctxFixture: mappingTestCase.ctxFixture,
      inputBlobKey: mappingTestCase.inputBlobKey,
      expectedBlobKey: mappingTestCase.expectedBlobKey,
    })
    .from(mappingTestCase);
  const out: TargetMappingExtras = { drafts: new Map(), testCases: [] };
  for (const { mappingId, ...version } of drafts) {
    const code = codeOf.get(mappingId);
    if (code !== undefined) out.drafts.set(code, version);
  }
  for (const { mappingId, ...c } of cases) {
    const code = codeOf.get(mappingId);
    if (code !== undefined) out.testCases.push({ mapping: code, ...c });
  }
  return out;
}

/** A draft version the import writes. */
export interface ImportMappingDraft {
  mapping: string;
  version: BundleMappingVersion;
}

/** A test case the import writes; its files are already stored under the keys. */
export interface ImportMappingTestCase {
  mapping: string;
  id: string;
  name: string;
  ctxFixture: unknown;
  inputBlobKey: string;
  expectedBlobKey: string;
}

/** A written draft or test case, for the audit log. */
export interface AppliedMappingExtra {
  table: 'mapping_version' | 'mapping_test_case';
  mapping: string;
  /** The test case name; absent for a draft. */
  name?: string;
  entityId: string;
}

/**
 * Writes planned drafts (status `draft`, `created_by` the importing user) and test cases in the
 * caller's tenant transaction, after `applyConfigImport` wrote the mappings. Mappings resolve by
 * code through `ids`. Throws CONFIG_INVALID when a mapping already has a draft or the draft's
 * version number is taken; the caller's transaction then rolls back (Q-217 point 2).
 */
export async function applyMappingExtras(
  tx: TenantTx,
  tenantId: string,
  ids: BundleIds,
  extras: { drafts: readonly ImportMappingDraft[]; testCases: readonly ImportMappingTestCase[] },
  options: ApplyOptions,
): Promise<AppliedMappingExtra[]> {
  const t = tenantId.toLowerCase();
  const applied: AppliedMappingExtra[] = [];
  const mappingIdOf = (c: string) => ids.mappings.get(c) ?? unknownRef('the import', 'mapping', c);
  if (extras.drafts.length > 0) {
    const versions = await tx
      .select({
        id: mappingVersion.id,
        mappingId: mappingVersion.mappingId,
        version: mappingVersion.version,
        status: mappingVersion.status,
      })
      .from(mappingVersion);
    for (const draft of extras.drafts) {
      const owner = `mappings ${draft.mapping}`;
      const mappingId = mappingIdOf(draft.mapping);
      const own = versions.filter((v) => v.mappingId === mappingId);
      if (own.some((v) => v.status === 'draft')) {
        throw new SpurError('CONFIG_INVALID', `${owner} already has a draft in this tenant`);
      }
      if (own.some((v) => v.version >= draft.version.version)) {
        throw new SpurError(
          'CONFIG_INVALID',
          `${owner} draft version ${draft.version.version} is not above every published version in this tenant`,
        );
      }
      const id = options.newId();
      try {
        await tx.insert(mappingVersion).values({
          id,
          tenantId: t,
          mappingId,
          ...draft.version,
          status: 'draft',
          createdBy: options.actorId,
          createdAt: options.now,
        });
      } catch (error) {
        throw withOwner(owner, error);
      }
      applied.push({ table: 'mapping_version', mapping: draft.mapping, entityId: id });
    }
  }
  for (const c of extras.testCases) {
    const owner = `mappings ${c.mapping} test case ${c.name}`;
    try {
      await insertValidated(tx, mappingTestCase, {
        id: c.id,
        tenantId: t,
        mappingId: mappingIdOf(c.mapping),
        name: c.name,
        ctxFixture: c.ctxFixture as Record<string, unknown>,
        inputBlobKey: c.inputBlobKey,
        expectedBlobKey: c.expectedBlobKey,
      });
    } catch (error) {
      throw withOwner(owner, error);
    }
    applied.push({ table: 'mapping_test_case', mapping: c.mapping, name: c.name, entityId: c.id });
  }
  return applied;
}
