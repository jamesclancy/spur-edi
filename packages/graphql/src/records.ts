import type {
  AckState,
  AlertRule,
  ArtifactKind,
  Direction,
  Editype,
  Role,
  RunTrigger,
  Stage,
  Status,
  UnknownPartnerPolicy,
  WebhookEventType,
  WebhookSubscription,
} from '@spur/domain';

// Record shapes the stub resolvers read. They mirror the section 7 tables: relations are
// held as ids and resolved by field resolvers. Enum values use the WP-004 lower-case
// vocabulary; the GraphQL enums map them to upper case. Times are ISO 8601 UTC strings.

type Id = string;
type Time = string;
type Json = unknown;

export interface UserRec {
  id: Id;
  email: string;
  name: string | null;
}
export interface TenantRec {
  id: Id;
  slug: string;
  name: string;
  /** CR-041: the mock world's tenant setting; absent means false. The API reads the database. */
  mfaRequired?: boolean;
  /** CR-094: the mock world's MCP payload access setting; absent means false. */
  mcpPayloadAccess?: boolean;
}
/** CR-090: the partners and partner groups a scoped membership names (REQ-SEC-015). */
export interface MembershipScopeRec {
  partnerIds?: Id[];
  partnerGroupIds?: Id[];
}
export interface MembershipRec {
  tenantId: Id;
  userId: Id;
  role: Role;
  /** CR-090: null or absent is the whole tenant. */
  scope?: MembershipScopeRec | null;
}
/** A pending invitation (CR-089); never its token or the token's hash. */
export interface InvitationRec {
  id: Id;
  tenantId: Id;
  /** Lower-cased. */
  email: string;
  role: Role;
  /** CR-090: copied to the membership on accept; null or absent is the whole tenant. */
  scope?: MembershipScopeRec | null;
  invitedById: Id;
  createdAt: string;
  expiresAt: string;
}
export interface InvitationPreviewRec {
  tenantName: string;
  role: Role;
  expiresAt: string;
}
/** The mock world's invitation row, with its token hash and state. */
export interface MockInvitationRec extends InvitationRec {
  tokenHash: string;
  acceptedAt: string | null;
  revokedAt: string | null;
}
/** CR-091: an email domain claimed for the tenant's identity provider. */
export interface EmailDomainRec {
  domain: string;
  verified: boolean;
  txtRecordName: string;
  txtRecordValue: string;
}
/** CR-091: the tenant's provider; never its URL, client id or client secret. */
export interface TenantIdentityProviderRec {
  type: 'saml' | 'oidc';
  enabled: boolean;
  domains: EmailDomainRec[];
}
/** The mock world's provider of one tenant, with its generated name (CR-091). */
export interface MockIdentityProviderRec extends TenantIdentityProviderRec {
  name: string;
}
export interface ApiKeyRec {
  id: Id;
  name: string;
  scopes: string[];
  createdById: Id | null;
  lastUsedAt: Time | null;
  revokedAt: Time | null;
}

export interface PartnerIdentifierRec {
  id: Id;
  standard: string;
  qualifier: string;
  value: string;
}
export interface PartnerRec {
  id: Id;
  code: string;
  name: string;
  isSelf: boolean;
  active: boolean;
  ackSlaMinutes: number | null;
  attributes: Json;
  identifiers: PartnerIdentifierRec[];
  /** CR-087: when the item was archived; absent or null when it is not. */
  archivedAt?: Time | null;
}
export interface PartnerGroupRec {
  id: Id;
  code: string;
  name: string;
  memberIds: Id[];
  /** CR-087: when the item was archived; absent or null when it is not. */
  archivedAt?: Time | null;
}
export interface EnvelopeProfileRec {
  id: Id;
  partnerId: Id | null;
  editype: Editype;
  settings: Json;
  /** CR-087: when the item was archived; absent or null when it is not. */
  archivedAt?: Time | null;
}

export interface ChannelRec {
  id: Id;
  code: string;
  name: string;
  direction: Direction;
  type: string;
  settings: Json;
  hasSecret: boolean;
  scheduleCron: string | null;
  timezone: string | null;
  filenameTemplate: string | null;
  archive: boolean;
  active: boolean;
  lastSuccessAt: Time | null;
  /**
   * CR-065 decision point 2: from the same health entry as `lastSuccessAt`; 0 and null when the
   * source has none (mocks, a channel never polled).
   */
  consecutiveFailures?: number;
  lastErrorCode?: string | null;
  /** CR-087: when the item was archived; absent or null when it is not. */
  archivedAt?: Time | null;
}

export type RouteMode = 'translate' | 'passthrough';
export interface RouteInboundRec {
  id: Id;
  channelId: Id;
  editype: Editype | null;
  messageType: string | null;
  fixedFromPartnerId: Id | null;
  fixedToPartnerId: Id | null;
  unknownPartnerPolicy: UnknownPartnerPolicy;
  seq: number;
}
export interface RouteOutboundRec {
  id: Id;
  channelId: Id;
  editype: Editype | null;
  messageType: string | null;
  toPartnerId: Id | null;
  toGroupId: Id | null;
  testIndicator: boolean | null;
  envelopeProfileId: Id | null;
  mergePolicy: Json;
  seq: number;
}
export interface RouteRec {
  id: Id;
  code: string;
  name: string;
  mode: RouteMode;
  active: boolean;
  settings: Json;
  inbound: RouteInboundRec[];
  outbound: RouteOutboundRec[];
  /** CR-087: when the item was archived; absent or null when it is not. */
  archivedAt?: Time | null;
}

export interface RuleRec {
  id: Id;
  fromEditype: Editype;
  fromMessageType: string;
  alt: string;
  fromPartnerId: Id | null;
  fromGroupId: Id | null;
  toPartnerId: Id | null;
  toGroupId: Id | null;
  mappingId: Id;
  pinnedVersionId: Id | null;
  priority: number;
  active: boolean;
  /** CR-087: when the item was archived; absent or null when it is not. */
  archivedAt?: Time | null;
}

export type GrammarStatus = 'draft' | 'published' | 'retired';
export interface GrammarRec {
  id: Id;
  editype: Editype;
  messageType: string;
  version: number;
  status: GrammarStatus;
  shared: boolean;
  extendsId: Id | null;
  title: string | null;
  description: string | null;
  body: Json;
  checksum: string;
  /** CR-087: when the item was archived; absent or null when it is not. */
  archivedAt?: Time | null;
}

export interface MappingVersionRec {
  id: Id;
  /** The mapping this version belongs to (CR-020). */
  mappingId: Id;
  version: number;
  status: 'draft' | 'published';
  source: string;
  sdkVersion: string;
  sourceHash: string;
  notes: string | null;
  createdById: Id | null;
  createdAt: Time;
  /** False for a draft saved with compile errors (SPEC-Q-250); absent means it compiled. */
  compiled?: boolean;
}
export interface MappingTestCaseRec {
  id: Id;
  name: string;
  ctxFixture: Json;
  /** Blob key of the case's input file (CR-027); absent when the case has none. */
  inputKey?: string;
  /** Blob key of the case's expected output file (CR-027); absent when the case has none. */
  expectedKey?: string;
}
export interface MappingRec {
  id: Id;
  code: string;
  name: string;
  fromEditype: Editype;
  fromMessageType: string;
  toEditype: Editype;
  toMessageType: string;
  currentVersionId: Id | null;
  draftVersionId: Id | null;
  versions: MappingVersionRec[];
  testCases: MappingTestCaseRec[];
  /** CR-087: when the item was archived; absent or null when it is not. */
  archivedAt?: Time | null;
}

export interface CodeListEntryRec {
  key: string;
  values: Json;
}
export interface CodeListRec {
  id: Id;
  code: string;
  name: string;
  columns: string[];
  updatedAt: Time;
  /** CR-087: when the item was archived; absent or null when it is not. */
  archivedAt?: Time | null;
}
/** A code list of the mock world, its entries inline; the API reads entries per list. */
export interface MockCodeListRec extends CodeListRec {
  entries: CodeListEntryRec[];
}
export interface CounterRec {
  key: string;
  /** Decimal digits; may exceed 32-bit Int (Q-011). */
  value: string;
}

export type RunStatus = 'running' | 'ok' | 'error';
export interface RunRec {
  id: Id;
  trigger: RunTrigger;
  status: RunStatus;
  routeId: Id | null;
  startedAt: Time;
  endedAt: Time | null;
  counts: { pending: number; ok: number; error: number };
}
export interface ArtifactErrorRec {
  code: string;
  message: string;
  severity: 'error' | 'warning';
  retryable: boolean;
  help: string | null;
  tenantCode: string | null;
  details: Json;
}
export interface ArtifactEventRec {
  at: Time;
  level: 'info' | 'warn' | 'error';
  code: string | null;
  message: string;
  data: Json;
}
export interface ArtifactRec {
  id: Id;
  kind: ArtifactKind;
  direction: Direction;
  stage: Stage;
  status: Status;
  editype: Editype | null;
  messageType: string | null;
  fromPartnerId: Id | null;
  toPartnerId: Id | null;
  businessRef: string | null;
  controlRef: string | null;
  test: boolean;
  filename: string | null;
  byteSize: number | null;
  routeId: Id | null;
  channelId: Id | null;
  runId: Id;
  mappingVersionId: Id | null;
  error: ArtifactErrorRec | null;
  ackState: AckState;
  ackDueAt: Time | null;
  parentIds: Id[];
  createdAt: Time;
  updatedAt: Time;
}
/** A mock world artifact: its events and document tree travel with it (WP-504 reads them apart). */
export interface MockArtifactRec extends ArtifactRec {
  events: ArtifactEventRec[];
  tree: Json;
}

export interface AuditEventRec {
  id: Id;
  actorId: Id | null;
  action: string;
  entityType: string;
  entityId: Id | null;
  before: Json;
  after: Json;
  at: Time;
}
export interface ConfigBundleRec {
  id: Id;
  version: number;
  manifest: Json;
  sourceEnv: string | null;
  createdById: Id | null;
  createdAt: Time;
}

export interface ConfigChangeRec {
  entityType: string;
  code: string;
  action: 'create' | 'update' | 'delete';
  before: Json;
  after: Json;
}
export interface ConfigDiffRec {
  diffHash: string;
  changes: ConfigChangeRec[];
}

/** `AlertRule` (CR-042): a rule as the API shows it, without its webhook reference. */
export interface AlertRuleRec {
  name: string;
  errorCodes: string[] | null;
  partnerIds: string[] | null;
  ackOverdue: boolean;
  notifyKind: 'email' | 'webhook';
  emailTo: string[];
  webhookSet: boolean;
}

/** `WebhookSubscription` (CR-092): without its ref; never a URL or a secret. */
export interface WebhookSubscriptionRec {
  id: string;
  name: string;
  events: WebhookEventType[];
  partnerIds: string[] | null;
  messageTypes: string[] | null;
  includeTest: boolean;
  active: boolean;
  urlSet: boolean;
  rotationEndsAt: string | null;
}

/** One tenant's records. */
export interface TenantData {
  partners: PartnerRec[];
  partnerGroups: PartnerGroupRec[];
  envelopeProfiles: EnvelopeProfileRec[];
  channels: ChannelRec[];
  routes: RouteRec[];
  rules: RuleRec[];
  grammars: GrammarRec[];
  mappings: MappingRec[];
  codeLists: MockCodeListRec[];
  counters: CounterRec[];
  runs: RunRec[];
  artifacts: MockArtifactRec[];
  apiKeys: ApiKeyRec[];
  auditEvents: AuditEventRec[];
  configBundles: ConfigBundleRec[];
  /** `tenant.settings.alertRules` (CR-042); absent means none. */
  alertRules?: AlertRule[];
  /** `tenant.settings.webhooks` (CR-092); absent means none. */
  webhooks?: WebhookSubscription[];
}

export interface World {
  users: UserRec[];
  tenants: TenantRec[];
  memberships: MembershipRec[];
  /** Invitations of every tenant (CR-089): accepting one crosses tenants. Absent means none. */
  invitations?: MockInvitationRec[];
  /** CR-091: identity providers by tenant id; discovery crosses tenants. Absent means none. */
  identityProviders?: Record<Id, MockIdentityProviderRec>;
  data: Record<Id, TenantData>;
}
