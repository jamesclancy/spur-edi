/**
 * Configuration database schema: every table of section 7 (WP-005). FROZEN at Gate G0;
 * after that, change it only through a change request (AGENTS.md).
 *
 * Rules applied here:
 * - Table and column names, nullability, uniqueness, check constraints and defaults follow
 *   section 7. A column is nullable only where section 7 writes `null`, plus the columns
 *   listed in Q-020 that record something that has not happened yet.
 * - Where section 7 omits a type: `uuid` for ids and foreign keys, `text` for codes and names,
 *   `timestamptz` for times, `int` for versions and priorities, `jsonb` for JSON.
 * - Every tenant-owned table carries `tenant_id` (Q-004). Foreign keys between tenant tables
 *   are composite `(tenant_id, x_id) -> parent (tenant_id, id)`, so a row can never point into
 *   another tenant (REQ-SEC-001). Each referenced parent therefore has `unique (tenant_id, id)`.
 * - Ids have no database default: rows get UUIDv7 ids from the application (REQ-CON-007).
 * - Row-level security, roles and grants are hand-written SQL in migrations/ (REQ-DB-007).
 */
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  foreignKey,
  integer,
  jsonb,
  type PgColumn,
  type PgTableExtraConfigValue,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** `check (column in (...))` with the values section 7 lists. */
const inList = (name: string, column: PgColumn, values: readonly string[]) =>
  check(name, sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(', '))})`);

/** Composite foreign key that keeps a reference inside one tenant (REQ-SEC-001). */
const tenantFk = (
  name: string,
  tenantId: AnyPgColumn,
  column: AnyPgColumn,
  parent: { tenantId: AnyPgColumn; id: AnyPgColumn },
) =>
  foreignKey({ name, columns: [tenantId, column], foreignColumns: [parent.tenantId, parent.id] });

/** Every tenant-owned table references `tenant (id)`. */
const tenantRef = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenant.id);

export const MEMBERSHIP_ROLES = ['admin', 'developer', 'operator', 'viewer'] as const;
/** CR-090: the roles a membership scope may restrict (REQ-SEC-015). */
export const SCOPED_ROLES = ['operator', 'viewer'] as const;
export const GRAMMAR_STATUSES = ['draft', 'published', 'retired'] as const;
export const MAPPING_VERSION_STATUSES = ['draft', 'published'] as const;
export const CHANNEL_DIRECTIONS = ['in', 'out'] as const;
export const ROUTE_MODES = ['translate', 'passthrough'] as const;

// -- tenancy and identity

export const tenant = pgTable('tenant', {
  id: uuid('id').primaryKey(),
  slug: text('slug').notNull().unique('tenant_slug_key'),
  name: text('name').notNull(),
  settings: jsonb('settings').notNull(),
  createdAt: timestamptz('created_at').notNull(),
});

/** Global: users can belong to several tenants (Q-004). Reached only through controlled lookups. */
export const appUser = pgTable('app_user', {
  id: uuid('id').primaryKey(),
  oidcSubject: text('oidc_subject').notNull().unique('app_user_oidc_subject_key'),
  email: text('email').notNull(),
  name: text('name').notNull(),
});

export const membership = pgTable(
  'membership',
  {
    tenantId: tenantRef(),
    userId: uuid('user_id')
      .notNull()
      .references(() => appUser.id),
    role: text('role').notNull(),
    /**
     * CR-090 (REQ-SEC-015): `{ "partnerIds": [uuid], "partnerGroupIds": [uuid] }`; null is the
     * whole tenant. Only an operator or viewer membership may carry one.
     */
    scope: jsonb('scope'),
  },
  (t) => [
    primaryKey({ name: 'membership_pkey', columns: [t.tenantId, t.userId] }),
    inList('membership_role_check', t.role, MEMBERSHIP_ROLES),
    check(
      'membership_scope_role_check',
      sql`${t.scope} is null or ${t.role} in (${sql.raw(SCOPED_ROLES.map((r) => `'${r}'`).join(', '))})`,
    ),
  ],
);

/** `key_hash` is a salted hash; there is no column for the raw key (REQ-SEC-005). */
export const apiKey = pgTable('api_key', {
  id: uuid('id').primaryKey(),
  tenantId: tenantRef(),
  name: text('name').notNull(),
  keyHash: text('key_hash').notNull(),
  scopes: text('scopes').array().notNull(),
  createdBy: uuid('created_by').notNull(),
  // SPEC-Q-020: nullable, the key may never have been used or revoked.
  lastUsedAt: timestamptz('last_used_at'),
  revokedAt: timestamptz('revoked_at'),
});

/**
 * CR-089 (REQ-SEC-014, Q-965): an invitation by email for someone who may never have signed in.
 * At most one pending invitation per tenant and email.
 */
export const invitation = pgTable(
  'invitation',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    /** Lower-cased email the invitation was sent to. */
    email: text('email').notNull(),
    role: text('role').notNull(), // membership_role_check values
    /** CR-090 scope, copied to the membership on accept; null = whole tenant. */
    scope: jsonb('scope'),
    /** Salted SHA-256 of the 32-byte token; the token itself is never stored. */
    tokenHash: text('token_hash').notNull().unique('invitation_token_hash_key'),
    invitedBy: uuid('invited_by').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    acceptedAt: timestamptz('accepted_at'),
    acceptedBy: uuid('accepted_by'),
    revokedAt: timestamptz('revoked_at'),
  },
  (t) => [
    uniqueIndex('invitation_pending_key')
      .on(t.tenantId, t.email)
      .where(sql`accepted_at is null and revoked_at is null`),
  ],
);

/**
 * CR-091 (REQ-SEC-016, Q-967): the tenant's own SAML or OIDC provider on the shared user pool,
 * one per tenant. `name` is generated by Spur. Neither the URL nor the client secret is kept:
 * both go to the identity service only.
 */
export const tenantIdentityProvider = pgTable('tenant_identity_provider', {
  tenantId: tenantRef().primaryKey(),
  name: text('name').notNull().unique('tenant_identity_provider_name_key'),
  type: text('type').notNull(), // 'saml' | 'oidc'
  enabled: boolean('enabled').notNull(),
  createdAt: timestamptz('created_at').notNull(),
  updatedAt: timestamptz('updated_at').notNull(),
});

/**
 * CR-091: an email domain a tenant claims for its provider, verified by a DNS TXT record. A
 * verified domain is unique across tenants; an unverified claim never blocks another tenant, so
 * the key is (tenant_id, domain) (SPEC-Q-1066).
 */
export const tenantEmailDomain = pgTable(
  'tenant_email_domain',
  {
    domain: text('domain').notNull(),
    tenantId: tenantRef(),
    /** The value the TXT record must hold; public by design, it proves control, not identity. */
    txtToken: text('txt_token').notNull(),
    verifiedAt: timestamptz('verified_at'),
    createdAt: timestamptz('created_at').notNull(),
  },
  (t) => [
    primaryKey({ name: 'tenant_email_domain_pkey', columns: [t.tenantId, t.domain] }),
    uniqueIndex('tenant_email_domain_verified_key')
      .on(t.domain)
      .where(sql`verified_at is not null`),
  ],
);

// -- partners

export const partner = pgTable(
  'partner',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    isSelf: boolean('is_self').notNull(),
    active: boolean('active').notNull(),
    ackSlaMinutes: integer('ack_sla_minutes'), // null: tenant default, then 24 hours (CR-032)
    attributes: jsonb('attributes').notNull(),
    archivedAt: timestamptz('archived_at'), // CR-087: null means not archived
  },
  (t) => [
    unique('partner_tenant_id_code_key').on(t.tenantId, t.code),
    unique('partner_tenant_id_id_key').on(t.tenantId, t.id),
    check('partner_ack_sla_minutes_check', sql`${t.ackSlaMinutes} > 0`),
  ],
);

export const partnerIdentifier = pgTable(
  'partner_identifier',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    partnerId: uuid('partner_id').notNull(),
    standard: text('standard').notNull(),
    qualifier: text('qualifier').notNull(),
    value: text('value').notNull(),
  },
  (t) => [
    unique('partner_identifier_tenant_id_standard_qualifier_value_key').on(
      t.tenantId,
      t.standard,
      t.qualifier,
      t.value,
    ),
    tenantFk('partner_identifier_partner_fk', t.tenantId, t.partnerId, partner),
  ],
);

export const partnerGroup = pgTable(
  'partner_group',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    archivedAt: timestamptz('archived_at'), // CR-087: null means not archived
  },
  (t) => [unique('partner_group_tenant_id_id_key').on(t.tenantId, t.id)],
);

export const partnerGroupMember = pgTable(
  'partner_group_member',
  {
    tenantId: tenantRef(),
    groupId: uuid('group_id').notNull(),
    partnerId: uuid('partner_id').notNull(),
  },
  (t) => [
    primaryKey({ name: 'partner_group_member_pkey', columns: [t.groupId, t.partnerId] }),
    tenantFk('partner_group_member_group_fk', t.tenantId, t.groupId, partnerGroup),
    tenantFk('partner_group_member_partner_fk', t.tenantId, t.partnerId, partner),
  ],
);

export const envelopeProfile = pgTable(
  'envelope_profile',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    partnerId: uuid('partner_id'),
    editype: text('editype').notNull(),
    settings: jsonb('settings').notNull(),
    archivedAt: timestamptz('archived_at'), // CR-087: null means not archived
  },
  (t) => [
    unique('envelope_profile_tenant_id_id_key').on(t.tenantId, t.id),
    tenantFk('envelope_profile_partner_fk', t.tenantId, t.partnerId, partner),
  ],
);

// -- formats and mappings

/**
 * `tenant_id` null marks a shared grammar pack, readable by every tenant and writable by no
 * application session (Q-004). The unique key treats nulls as equal so shared packs are unique
 * too. A trigger in migrations/ keeps `extends_id` on a shared grammar or one of the same tenant.
 */
export const grammar = pgTable(
  'grammar',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenant.id),
    editype: text('editype').notNull(),
    messageType: text('message_type').notNull(),
    version: integer('version').notNull(),
    status: text('status').notNull(),
    extendsId: uuid('extends_id').references((): AnyPgColumn => grammar.id),
    body: jsonb('body').notNull(),
    checksum: text('checksum').notNull(),
    archivedAt: timestamptz('archived_at'), // CR-087: null means not archived
  },
  (t) => [
    unique('grammar_tenant_id_editype_message_type_version_key')
      .on(t.tenantId, t.editype, t.messageType, t.version)
      .nullsNotDistinct(),
    inList('grammar_status_check', t.status, GRAMMAR_STATUSES),
  ],
);

export const mapping = pgTable(
  'mapping',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    fromEditype: text('from_editype').notNull(),
    fromMessageType: text('from_message_type').notNull(),
    toEditype: text('to_editype').notNull(),
    toMessageType: text('to_message_type').notNull(),
    // SPEC-Q-020: nullable, a new mapping has no version yet.
    currentVersionId: uuid('current_version_id'),
    archivedAt: timestamptz('archived_at'), // CR-087: null means not archived
  },
  (t): PgTableExtraConfigValue[] => [
    unique('mapping_tenant_id_id_key').on(t.tenantId, t.id),
    tenantFk('mapping_current_version_fk', t.tenantId, t.currentVersionId, mappingVersion),
  ],
);

export const mappingVersion = pgTable(
  'mapping_version',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    mappingId: uuid('mapping_id').notNull(),
    version: integer('version').notNull(),
    source: text('source').notNull(),
    // SPEC-Q-020: nullable, a draft may not compile yet and notes are optional.
    compiledJs: text('compiled_js'),
    sourceMap: text('source_map'),
    sdkVersion: text('sdk_version').notNull(),
    sourceHash: text('source_hash').notNull(),
    status: text('status').notNull(),
    notes: text('notes'),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamptz('created_at').notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('mapping_version_tenant_id_id_key').on(t.tenantId, t.id),
    tenantFk('mapping_version_mapping_fk', t.tenantId, t.mappingId, mapping),
    inList('mapping_version_status_check', t.status, MAPPING_VERSION_STATUSES),
  ],
);

export const mappingTestCase = pgTable(
  'mapping_test_case',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    mappingId: uuid('mapping_id').notNull(),
    name: text('name').notNull(),
    inputBlobKey: text('input_blob_key').notNull(),
    ctxFixture: jsonb('ctx_fixture').notNull(),
    expectedBlobKey: text('expected_blob_key').notNull(),
  },
  (t) => [tenantFk('mapping_test_case_mapping_fk', t.tenantId, t.mappingId, mapping)],
);

export const translationRule = pgTable(
  'translation_rule',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    fromEditype: text('from_editype').notNull(),
    fromMessageType: text('from_message_type').notNull(),
    alt: text('alt').notNull().default(''),
    fromPartnerId: uuid('from_partner_id'),
    fromGroupId: uuid('from_group_id'),
    toPartnerId: uuid('to_partner_id'),
    toGroupId: uuid('to_group_id'),
    mappingId: uuid('mapping_id').notNull(),
    pinnedVersionId: uuid('pinned_version_id'),
    priority: integer('priority').notNull().default(0),
    active: boolean('active').notNull(),
    archivedAt: timestamptz('archived_at'), // CR-087: null means not archived
  },
  (t) => [
    tenantFk('translation_rule_from_partner_fk', t.tenantId, t.fromPartnerId, partner),
    tenantFk('translation_rule_from_group_fk', t.tenantId, t.fromGroupId, partnerGroup),
    tenantFk('translation_rule_to_partner_fk', t.tenantId, t.toPartnerId, partner),
    tenantFk('translation_rule_to_group_fk', t.tenantId, t.toGroupId, partnerGroup),
    tenantFk('translation_rule_mapping_fk', t.tenantId, t.mappingId, mapping),
    tenantFk('translation_rule_pinned_version_fk', t.tenantId, t.pinnedVersionId, mappingVersion),
  ],
);

export const codeList = pgTable(
  'code_list',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    columns: text('columns').array().notNull(),
    updatedAt: timestamptz('updated_at').notNull(),
    archivedAt: timestamptz('archived_at'), // CR-087: null means not archived
  },
  (t) => [unique('code_list_tenant_id_id_key').on(t.tenantId, t.id)],
);

export const codeListEntry = pgTable(
  'code_list_entry',
  {
    tenantId: tenantRef(),
    listId: uuid('list_id').notNull(),
    key: text('key').notNull(),
    values: jsonb('values').notNull(),
  },
  (t) => [
    unique('code_list_entry_list_id_key_key').on(t.listId, t.key),
    tenantFk('code_list_entry_list_fk', t.tenantId, t.listId, codeList),
  ],
);

// -- flow configuration

/** `secret_ref` points to the SecretStore; no column holds a secret value (REQ-DB-006). */
export const channel = pgTable(
  'channel',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    direction: text('direction').notNull(),
    type: text('type').notNull(),
    settings: jsonb('settings').notNull(),
    secretRef: text('secret_ref'),
    scheduleCron: text('schedule_cron'),
    timezone: text('timezone').notNull(),
    filenameTemplate: text('filename_template'),
    archive: boolean('archive').notNull(),
    active: boolean('active').notNull(),
    archivedAt: timestamptz('archived_at'), // CR-087: null means not archived
  },
  (t) => [
    unique('channel_tenant_id_id_key').on(t.tenantId, t.id),
    inList('channel_direction_check', t.direction, CHANNEL_DIRECTIONS),
  ],
);

export const route = pgTable(
  'route',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    mode: text('mode').notNull(),
    active: boolean('active').notNull(),
    settings: jsonb('settings').notNull(),
    archivedAt: timestamptz('archived_at'), // CR-087: null means not archived
  },
  (t) => [
    unique('route_tenant_id_id_key').on(t.tenantId, t.id),
    inList('route_mode_check', t.mode, ROUTE_MODES),
  ],
);

export const routeInbound = pgTable(
  'route_inbound',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    routeId: uuid('route_id').notNull(),
    channelId: uuid('channel_id').notNull(),
    editype: text('editype').notNull(),
    messageType: text('message_type'),
    fixedFromPartnerId: uuid('fixed_from_partner_id'),
    fixedToPartnerId: uuid('fixed_to_partner_id'),
    unknownPartnerPolicy: text('unknown_partner_policy').notNull(),
    seq: integer('seq').notNull(),
  },
  (t) => [
    tenantFk('route_inbound_route_fk', t.tenantId, t.routeId, route),
    tenantFk('route_inbound_channel_fk', t.tenantId, t.channelId, channel),
    tenantFk('route_inbound_fixed_from_partner_fk', t.tenantId, t.fixedFromPartnerId, partner),
    tenantFk('route_inbound_fixed_to_partner_fk', t.tenantId, t.fixedToPartnerId, partner),
  ],
);

export const routeOutbound = pgTable(
  'route_outbound',
  {
    id: uuid('id').primaryKey(),
    tenantId: tenantRef(),
    routeId: uuid('route_id').notNull(),
    channelId: uuid('channel_id').notNull(),
    editype: text('editype'),
    messageType: text('message_type'),
    toPartnerId: uuid('to_partner_id'),
    toGroupId: uuid('to_group_id'),
    testIndicator: text('test_indicator'),
    envelopeProfileId: uuid('envelope_profile_id'),
    mergePolicy: jsonb('merge_policy').notNull(),
    seq: integer('seq').notNull(),
  },
  (t) => [
    tenantFk('route_outbound_route_fk', t.tenantId, t.routeId, route),
    tenantFk('route_outbound_channel_fk', t.tenantId, t.channelId, channel),
    tenantFk('route_outbound_to_partner_fk', t.tenantId, t.toPartnerId, partner),
    tenantFk('route_outbound_to_group_fk', t.tenantId, t.toGroupId, partnerGroup),
    tenantFk(
      'route_outbound_envelope_profile_fk',
      t.tenantId,
      t.envelopeProfileId,
      envelopeProfile,
    ),
  ],
);

// -- governance and snapshots

/** Append-only for the application role: insert and select only. */
export const auditEvent = pgTable('audit_event', {
  id: uuid('id').primaryKey(),
  tenantId: tenantRef(),
  actorId: uuid('actor_id').notNull(),
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: uuid('entity_id').notNull(),
  // SPEC-Q-020: nullable, a create has no before image and a delete no after image.
  before: jsonb('before'),
  after: jsonb('after'),
  at: timestamptz('at').notNull(),
});

export const configBundle = pgTable('config_bundle', {
  id: uuid('id').primaryKey(),
  tenantId: tenantRef(),
  version: integer('version').notNull(),
  manifest: jsonb('manifest').notNull(),
  blobKey: text('blob_key').notNull(),
  sourceEnv: text('source_env').notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamptz('created_at').notNull(),
});

export const configSnapshot = pgTable(
  'config_snapshot',
  {
    tenantId: tenantRef(),
    version: integer('version').notNull(),
    blobKey: text('blob_key').notNull(),
    checksum: text('checksum').notNull(),
    createdAt: timestamptz('created_at').notNull(),
  },
  (t) => [primaryKey({ name: 'config_snapshot_pkey', columns: [t.tenantId, t.version] })],
);

/** Every table of section 7, in section order. */
export const ALL_TABLES = {
  tenant,
  app_user: appUser,
  membership,
  api_key: apiKey,
  partner,
  partner_identifier: partnerIdentifier,
  partner_group: partnerGroup,
  partner_group_member: partnerGroupMember,
  envelope_profile: envelopeProfile,
  grammar,
  mapping,
  mapping_version: mappingVersion,
  mapping_test_case: mappingTestCase,
  translation_rule: translationRule,
  code_list: codeList,
  code_list_entry: codeListEntry,
  channel,
  route,
  route_inbound: routeInbound,
  route_outbound: routeOutbound,
  audit_event: auditEvent,
  config_bundle: configBundle,
  config_snapshot: configSnapshot,
} as const;

export type TableName = keyof typeof ALL_TABLES;
