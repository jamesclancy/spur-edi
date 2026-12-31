import type {
  AckState,
  AlertRule,
  ArtifactKind,
  Direction,
  Editype,
  PresignPutMetaLike,
  Role,
  RunTrigger,
  Stage,
  Status,
  WebhookSubscription,
} from '@spur/domain';
import DataLoader from 'dataloader';
import type { ArchivePayloadRec, ConfigKind, ConfigUsageRec } from '../archive.ts';
import type { AuditEntry } from '../audit.ts';
import type {
  ApiKeyRec,
  ArtifactErrorRec,
  ArtifactEventRec,
  ArtifactRec,
  AuditEventRec,
  ChannelRec,
  CodeListEntryRec,
  CodeListRec,
  ConfigBundleRec,
  ConfigDiffRec,
  CounterRec,
  EnvelopeProfileRec,
  GrammarRec,
  InvitationPreviewRec,
  InvitationRec,
  MappingRec,
  MappingTestCaseRec,
  MappingVersionRec,
  MembershipRec,
  MembershipScopeRec,
  PartnerGroupRec,
  PartnerRec,
  RouteInboundRec,
  RouteMode,
  RouteOutboundRec,
  RouteRec,
  RuleRec,
  RunRec,
  RunStatus,
  TenantIdentityProviderRec,
  TenantRec,
  UserRec,
} from '../records.ts';
import type { UserErrorShape } from '../schema/common.ts';
import type { ScriptErrorShape, ValidationIssueShape } from '../schema/issues.ts';
import type { WebhookDeliveryPage, WebhookSubscriptionWrite } from '../webhooks.ts';

// Batch methods return one entry per id, in order, with null for an id that is missing or not
// visible in the request's tenant. List relations return one (possibly empty) list per id.

/** Identity area (WP-501): users, tenants and the caller's memberships. */
export interface IdentitySource {
  getUsers(ids: readonly string[]): Promise<(UserRec | null)[]>;
  getTenants(ids: readonly string[]): Promise<(TenantRec | null)[]>;
  /** Every membership of the user across tenants (Q-070); the API allows only the caller. */
  membershipsOfUser(userId: string): Promise<MembershipRec[]>;
  /**
   * CR-041: true when the tenant requires MFA. Only for a tenant `getTenants` shows the caller;
   * false for any other.
   */
  mfaRequired(tenantId: string): Promise<boolean>;
  /**
   * CR-094: true when the tenant has turned on MCP payload access. Only for a tenant `getTenants`
   * shows the caller; false for any other. Read afresh by each request (REQ-MCP-010).
   */
  mcpPayloadAccess(tenantId: string): Promise<boolean>;
}

/** A source mutation's outcome: the changed record, or user errors (REQ-API-004). */
export type SourceResult<T> = { ok: T } | { errors: UserErrorShape[] };

/** `PartnerFilter`; absent and null both mean "any". */
export interface PartnerListFilter {
  search?: string | null;
  active?: boolean | null;
  isSelf?: boolean | null;
  groupId?: string | null;
  /** CR-090: only these partners (a scoped principal's scope); an empty list matches none. */
  partnerIds?: readonly string[];
  /** CR-087: archived partners too; left out by default. */
  includeArchived?: boolean;
}
/** The rows of one page; `limit` may ask for one more, to see whether a page follows. */
export interface PageSlice {
  offset: number;
  limit: number;
}

// Upsert inputs after Zod validation. An absent field keeps the stored value on an update and
// takes the default on a create; where null is allowed it clears the value.

export interface PartnerWrite {
  id?: string;
  code: string;
  name: string;
  isSelf?: boolean;
  active?: boolean;
  ackSlaMinutes?: number | null;
  attributes?: Record<string, unknown>;
  /** Replaces every identifier of the partner. */
  identifiers?: { standard: string; qualifier: string; value: string }[];
}
export interface PartnerGroupWrite {
  id?: string;
  code: string;
  name: string;
  /** Every member, each once. */
  memberIds: string[];
}
export interface EnvelopeProfileWrite {
  id?: string;
  partnerId?: string | null;
  editype: Editype;
  settings: Record<string, unknown>;
}

/** Partners, groups and envelope profiles (WP-502). Each change publishes a config snapshot. */
export interface PartnersSource {
  getPartners(ids: readonly string[]): Promise<(PartnerRec | null)[]>;
  getPartnerGroups(ids: readonly string[]): Promise<(PartnerGroupRec | null)[]>;
  getEnvelopeProfiles(ids: readonly string[]): Promise<(EnvelopeProfileRec | null)[]>;
  /** The groups each partner belongs to (`Partner.groups`). */
  groupsOfPartners(partnerIds: readonly string[]): Promise<PartnerGroupRec[][]>;
  /** The envelope profiles of each partner (`Partner.envelopeProfiles`). */
  envelopeProfilesOfPartners(partnerIds: readonly string[]): Promise<EnvelopeProfileRec[][]>;
  listPartners(filter: PartnerListFilter, slice: PageSlice): Promise<PartnerRec[]>;
  /** Every group, members or not, ordered by code (CR-024); `search` matches code or name. */
  listPartnerGroups(
    search: string | null,
    slice: PageSlice,
    /** CR-087: archived groups too; left out by default. */
    includeArchived?: boolean,
  ): Promise<PartnerGroupRec[]>;
  upsertPartner(input: PartnerWrite, record: RecordAudit): Promise<SourceResult<PartnerRec>>;
  /** Refused while anything references the partner (Q-074); null when it is not visible. */
  deletePartner(id: string, record: RecordAudit): Promise<SourceResult<PartnerRec> | null>;
  upsertPartnerGroup(
    input: PartnerGroupWrite,
    record: RecordAudit,
  ): Promise<SourceResult<PartnerGroupRec>>;
  upsertEnvelopeProfile(
    input: EnvelopeProfileWrite,
    record: RecordAudit,
  ): Promise<SourceResult<EnvelopeProfileRec>>;
}

/** `upsertChannel` input; absent and null as for the partner inputs. */
export interface ChannelWrite {
  id?: string;
  code: string;
  name: string;
  direction: Direction;
  type: string;
  /** Checked against the base schema; the source checks the type's own schema (REQ-DB-004). */
  settings: Record<string, unknown>;
  scheduleCron?: string | null;
  timezone?: string | null;
  filenameTemplate?: string | null;
  archive?: boolean;
  active?: boolean;
}

/** `ChannelTestResult` (REQ-CH-005). */
export interface ChannelTestOutcome {
  ok: boolean;
  latencyMs: number | null;
  errorCode: string | null;
  message: string | null;
}

/** Channels (WP-502). No method returns a secret value (REQ-CH-004). */
export interface ChannelsSource {
  getChannels(ids: readonly string[]): Promise<(ChannelRec | null)[]>;
  list(direction: Direction | null): Promise<ChannelRec[]>;
  upsert(input: ChannelWrite, record: RecordAudit): Promise<SourceResult<ChannelRec>>;
  /** Stores the secret in the SecretStore and its reference on the channel; null when unknown. */
  setSecret(
    id: string,
    secret: Record<string, unknown>,
    record: RecordAudit,
  ): Promise<SourceResult<ChannelRec> | null>;
  /** Connects through the channel's adapter; null when the channel is not visible. */
  test(id: string): Promise<ChannelTestOutcome | null>;
  /** Outbound addresses of this deployment (REQ-ARC-004). */
  egressAddresses(): readonly string[];
}

/** One leg of `upsertRoute` after Zod validation; null means "none". */
export type RouteInboundWrite = Omit<RouteInboundRec, 'id'>;
export type RouteOutboundWrite = Omit<RouteOutboundRec, 'id'>;

/** `upsertRoute` input; absent `active` and `settings` keep the stored values (Q-268). */
export interface RouteWrite {
  id?: string;
  code: string;
  name: string;
  mode: RouteMode;
  active?: boolean;
  settings?: Record<string, unknown>;
  /** Replace every leg of the route. */
  inbound: RouteInboundWrite[];
  outbound: RouteOutboundWrite[];
}

/** `DryRunOutput`: one outbound file a dry run would send. */
export interface DryRunOutputShape {
  editype: Editype;
  messageType: string | null;
  toPartnerId: string | null;
  channelId: string | null;
  filename: string | null;
  /** The serialized output, cut to a fixed size; null for a binary output. */
  preview: string | null;
}

/** `DryRunResult` (section 13, WP-504c). */
export interface DryRunResultShape {
  ok: boolean;
  documents: number;
  outputs: DryRunOutputShape[];
  issues: ValidationIssueShape[];
  error: ArtifactErrorRec | null;
}

/** Routes with their legs (WP-502b). Each change publishes a config snapshot. */
export interface RoutesSource {
  getRoutes(ids: readonly string[]): Promise<(RouteRec | null)[]>;
  /** Every route of the tenant, by code. */
  list(): Promise<RouteRec[]>;
  upsert(input: RouteWrite, record: RecordAudit): Promise<SourceResult<RouteRec>>;
  /**
   * Runs a staged sample (key already checked) through the route against the tenant's current
   * config snapshot, writing nothing (WP-504c). A route the tenant cannot see is a user error on
   * `routeId`, an upload that cannot be read one on `uploadKey`.
   */
  dryRun(routeId: string, uploadKey: string): Promise<SourceResult<DryRunResultShape>>;
}

/** `RuleFilter`; absent and null both mean "any". */
export interface RuleListFilter {
  fromEditype?: Editype | null;
  fromMessageType?: string | null;
  mappingId?: string | null;
  partnerId?: string | null;
  active?: boolean | null;
}

/**
 * `upsertTranslationRule` input. An absent field keeps the stored value on an update and takes
 * the default on a create; null clears a partner, group or pin (SPEC-Q-268).
 */
export interface RuleWrite {
  id?: string;
  fromEditype: Editype;
  fromMessageType: string;
  alt?: string;
  fromPartnerId?: string | null;
  fromGroupId?: string | null;
  toPartnerId?: string | null;
  toGroupId?: string | null;
  mappingId: string;
  pinnedVersionId?: string | null;
  priority?: number;
  active?: boolean;
}

/** `ResolveTranslationInput`. */
export interface ResolveTranslationArgs {
  fromEditype: Editype;
  fromMessageType: string;
  alt?: string | null;
  fromPartnerId?: string | null;
  toPartnerId?: string | null;
}

/** One scored candidate of `resolveTranslation`. */
export interface TranslationCandidateShape {
  rule: RuleRec;
  score: number;
}

/** `TranslationResolution` (REQ-PRT-011): the winner, or why none fires. */
export interface TranslationResolutionShape {
  rule: RuleRec | null;
  score: number | null;
  /** Best first. */
  candidates: TranslationCandidateShape[];
  errorCode: string | null;
}

/**
 * Translation rules (WP-502b). Each change publishes a config snapshot; none is saved that
 * would make two active rules tie (REQ-PRT-010, Q-262).
 */
export interface RulesSource {
  getRules(ids: readonly string[]): Promise<(RuleRec | null)[]>;
  list(filter: RuleListFilter): Promise<RuleRec[]>;
  upsert(input: RuleWrite, record: RecordAudit): Promise<SourceResult<RuleRec>>;
  /** Which active rule fires for the input, with every scored candidate (REQ-PRT-011). */
  resolve(input: ResolveTranslationArgs): Promise<TranslationResolutionShape>;
}

/** `saveGrammarDraft` input after Zod validation; `body` is checked by the source. */
export interface GrammarDraftInput {
  id?: string;
  editype: Editype;
  messageType: string;
  extendsId?: string;
  body: Record<string, unknown>;
}

/** `ParseResult`: a sample parsed with a grammar and its overlays (REQ-GRM-004). */
export interface ParseResultShape {
  ok: boolean;
  documents: number;
  /** The first document's tree; null when the sample holds none. */
  tree: unknown;
  issues: ValidationIssueShape[];
}

/** Grammars (WP-503): the tenant's grammars plus the shared packs (REQ-GRM-001, REQ-GRM-002). */
export interface GrammarsSource {
  getGrammars(ids: readonly string[]): Promise<(GrammarRec | null)[]>;
  list(filter: { editype?: Editype; search?: string }): Promise<GrammarRec[]>;
  /** Creates or rewrites the tenant's draft; published rows are never edited. */
  saveDraft(input: GrammarDraftInput, record: RecordAudit): Promise<SourceResult<GrammarRec>>;
  /**
   * Publishes a draft with the next version and its checksum, then the tenant's config
   * snapshot (REQ-ARC-006); null when the grammar is not visible.
   */
  publish(id: string, record: RecordAudit): Promise<SourceResult<GrammarRec> | null>;
  /** Parses a staged sample (key already checked); null when the grammar is not visible. */
  parseSample(grammarId: string, uploadKey: string): Promise<ParseResultShape | null>;
}

/** `saveMappingDraft` input after Zod validation. */
export interface MappingDraftWrite {
  mappingId?: string;
  code: string;
  name: string;
  fromEditype: Editype;
  fromMessageType: string;
  toEditype: Editype;
  toMessageType: string;
  source: string;
}

/** `upsertMappingTestCase` input after Zod validation and the upload key checks. */
export interface MappingTestCaseWrite {
  id?: string;
  mappingId: string;
  name: string;
  /** Checked staging keys; absent keeps the case's file, null clears the expected file. */
  inputKey?: string;
  expectedKey?: string | null;
  ctxFixture?: unknown;
}

/** What `publishMapping` publishes: the draft its tests ran on, and any admin override. */
export interface MappingPublish {
  draftVersionId: string;
  /** The tested draft's source hash; a draft changed since is not published. */
  sourceHash: string;
  notes: string | null;
  /** Set when cases failed and an admin overrode them (REQ-SCR-011). */
  override: { reason: string; failedCaseIds: string[] } | null;
}

/**
 * A saved draft, with the compile errors of a draft saved that does not compile (SPEC-Q-250);
 * or user errors and nothing saved.
 */
export type MappingDraftResult =
  { ok: MappingRec; errors?: UserErrorShape[] } | { errors: UserErrorShape[] };

/** Mappings (WP-503): versions and test cases come with each mapping. */
export interface MappingsSource {
  getMappings(ids: readonly string[]): Promise<(MappingRec | null)[]>;
  getMappingVersions(ids: readonly string[]): Promise<(MappingVersionRec | null)[]>;
  list(search: string | null): Promise<MappingRec[]>;
  /**
   * Creates the mapping or updates it, and creates or replaces its single draft version, which
   * compiles (REQ-SCR-001); compile errors are user errors and nothing is stored.
   */
  saveDraft(input: MappingDraftWrite, record: RecordAudit): Promise<MappingDraftResult>;
  /** Null when the mapping is not visible. */
  upsertTestCase(
    input: MappingTestCaseWrite,
    record: RecordAudit,
  ): Promise<SourceResult<MappingTestCaseRec> | null>;
  /**
   * Publishes the draft as a new immutable version, makes it current and publishes the tenant's
   * config snapshot (REQ-SCR-010); null when the mapping is not visible.
   */
  publish(
    mappingId: string,
    publish: MappingPublish,
    record: RecordAudit,
  ): Promise<SourceResult<MappingRec> | null>;
}

/** One test case of a mapping test run (REQ-SCR-011, CR-027). */
export interface MappingCaseRun {
  testCase: MappingTestCaseRec;
  passed: boolean;
  diff: string | null;
  error: ScriptErrorShape | null;
  /** The produced output tree, an array of trees for several documents; null on an error. */
  output: unknown;
}

/** A mapping test run: one result per case and the run's usage warnings (section 14). */
export interface MappingTestRun {
  cases: MappingCaseRun[];
  /** Each (code, path) pair once; warnings never change `passed` or `failed`. */
  warnings: ValidationIssueShape[];
}

/**
 * The mapping studio's test bench (CR-027). The mock world serves seeded files and outcomes; the
 * API server runs the WP-205 test bench over the blob store and the script runtime (WP-503).
 */
export interface MappingTestsSource {
  /** A GET URL for a test-case file, presigned for `ttlSeconds`; null when none can be given. */
  fileUrl(key: string, ttlSeconds: number): Promise<string | null>;
  /**
   * Runs the mapping's draft (or current version) against its test cases. A missing draft or
   * current version is a CONFLICT error.
   */
  run(mapping: MappingRec, draft: boolean): Promise<MappingTestRun>;
}

/** `upsertCodeList` input after Zod validation (every entry's values within `columns`). */
export interface CodeListWrite {
  id?: string;
  code: string;
  name: string;
  columns: string[];
  /** Absent keeps the entries; present replaces them all. */
  entries?: CodeListEntryRec[];
}

export type CodeListImportMode = 'merge' | 'replace';

/**
 * Code lists (WP-503, REQ-CL-001). Every change publishes the tenant's config snapshot, which
 * carries the lists to the workers (REQ-CL-003).
 */
export interface CodeListsSource {
  getCodeLists(ids: readonly string[]): Promise<(CodeListRec | null)[]>;
  list(): Promise<CodeListRec[]>;
  /**
   * The entries of each list by key, one (possibly empty) list per id; `search` matches part of
   * a key or value. One batch for every list of a request (REQ-API-007).
   */
  entriesOfLists(listIds: readonly string[], search: string | null): Promise<CodeListEntryRec[][]>;
  upsert(input: CodeListWrite, record: RecordAudit): Promise<SourceResult<CodeListRec>>;
  /** Imports a staged CSV (key already checked); null when the list is not visible. */
  importCsv(
    listId: string,
    uploadKey: string,
    mode: CodeListImportMode,
    record: RecordAudit,
  ): Promise<SourceResult<CodeListRec> | null>;
}

/** Counters over the tracking store (WP-505, REQ-CNT-002, Q-024): every role reads (Q-225). */
export interface CountersSource {
  /**
   * The counters of the tenant whose key starts with `prefix`, values as decimal digits.
   * `truncated` is true when a read limit stopped the listing before the end (SPEC-Q-213).
   */
  list(prefix: string): Promise<{ counters: CounterRec[]; truncated: boolean }>;
  /** One counter, or null when it does not exist. */
  get(key: string): Promise<CounterRec | null>;
  reset(key: string, value: bigint): Promise<void>;
}

/** GraphQL `ArtifactFilter` after validation, times as ISO instants (section 13). */
export interface ArtifactListFilter {
  kind?: ArtifactKind;
  direction?: Direction;
  stage?: Stage[];
  status?: Status[];
  partnerId?: string;
  routeId?: string;
  channelId?: string;
  messageType?: string;
  businessRef?: string;
  controlRef?: string;
  filename?: string;
  test?: boolean;
  ackState?: AckState[];
  /** Inclusive. */
  from: string;
  /** Exclusive. */
  to: string;
  /**
   * The principal's partner scope (REQ-SEC-015), set only by `scopeSources`: artifacts whose
   * sender or receiver is one of these. Applied in the query with the other fields.
   */
  partnerIds?: string[];
}

/** GraphQL `RunFilter` after validation, times as ISO instants on `startedAt`. */
export interface RunListArgs {
  trigger?: RunTrigger[];
  status?: RunStatus[];
  routeId?: string;
  /** Inclusive. */
  from?: string;
  /** Exclusive. */
  to?: string;
}

/** One keyset page read from a store: `endCursor` continues after the last item. */
export interface CursorPage<T> {
  items: T[];
  endCursor: string | null;
  hasNextPage: boolean;
}

/**
 * Artifacts and runs of the request's tenant (WP-504). Lists read the search index; single
 * artifacts, lineage, events and runs read the tracking store, so they show current state while
 * the index catches up (REQ-API-011, REQ-TRK-005). The tenant comes from the principal only.
 */
export interface RunsSource {
  /** Most nodes `trace` returns; the API default applies when absent. */
  traceNodeCap?: number;
  getRuns(ids: readonly string[]): Promise<(RunRec | null)[]>;
  /** Newest first (CR-033 `listRuns`); `after` is a previous page's `endCursor`. */
  listRuns(filter: RunListArgs, first: number, after: string | null): Promise<CursorPage<RunRec>>;
  /** Tracking store reads, one per id. */
  getArtifacts(ids: readonly string[]): Promise<(ArtifactRec | null)[]>;
  /** The children of each parent from the tracking store, one list per id. */
  childrenOf(parentIds: readonly string[]): Promise<ArtifactRec[][]>;
  /** The search index, newest first; chunk files (Q-259) are left out. */
  searchArtifacts(
    filter: ArtifactListFilter,
    first: number,
    after: string | null,
  ): Promise<CursorPage<ArtifactRec>>;
  /** State changes and errors, oldest first. */
  eventsOf(artifactId: string): Promise<ArtifactEventRec[]>;
  /** A document's tree from its chunk object, one ranged GET (REQ-BLOB-005); null otherwise. */
  tree(artifactId: string): Promise<unknown>;
  /** A GET URL for the artifact's bytes, presigned for `ttlSeconds`; null without payload. */
  downloadUrl(artifactId: string, ttlSeconds: number): Promise<string | null>;
}

/** A run action's outcome: the run it started, or null, and user errors (REQ-API-004). */
export interface RunActionResult {
  run: RunRec | null;
  errors: UserErrorShape[];
}

/** Why `discardArtifacts` leaves an artifact in another status (section 8 status table). */
export const DISCARD_REFUSED = 'Only a queued artifact or one in error can be discarded';

/** Code of the event a discard appends, whose data carries the reason. */
export const DISCARDED_EVENT_CODE = 'DISCARDED';

/** `discardArtifacts`: how many moved, which, and a user error per id that did not. */
export interface DiscardResult {
  affected: number;
  /** In list order. */
  discardedIds: string[];
  errors: UserErrorShape[];
}

/**
 * Operator actions on runs and artifacts (WP-504b, section 8 "Run modes"). Each returns at once,
 * while the work is still queued (REQ-API-009). A problem with one id of a bulk action is a user
 * error with `field: ["ids", "<index>"]`, and the other ids still proceed (REQ-API-004). The
 * tenant and the actor come from the principal only (REQ-SEC-001). The resolver audits.
 */
export interface ActionsSource {
  /** A manual run of the route's inbound channels. */
  runRoute(routeId: string): Promise<RunActionResult>;
  /** A manual run for one uploaded file; the key was checked with `resolveUploadKey`. */
  submitInbound(channelId: string, uploadKey: string): Promise<RunActionResult>;
  /** `error` artifacts back to `queued` at their failed stage. */
  retryArtifacts(ids: readonly string[]): Promise<RunActionResult>;
  /** Received files restart at parse; their old descendants become `superseded`. */
  reprocessArtifacts(ids: readonly string[]): Promise<RunActionResult>;
  /** Sent files go out again, through `channelId` when given. */
  resendArtifacts(ids: readonly string[], channelId: string | null): Promise<RunActionResult>;
  /** `queued` and `error` artifacts to `discarded`, each with an event carrying the reason. */
  discardArtifacts(ids: readonly string[], reason: string): Promise<DiscardResult>;
}

/** `stats(from, to, bucket)` input. */
export interface StatsArgs {
  from: string;
  to: string;
  bucket: 'hour' | 'day';
  /** The principal's partner scope (REQ-SEC-015), set only by `scopeSources`. */
  partnerIds?: string[];
}

/** One bucket of counts, the `StatsPoint` fields plus overdue acknowledgements. */
export interface StatsPointShape {
  at: string;
  filesReceived: number;
  documents: number;
  filesSent: number;
  errors: number;
  ackOverdue: number;
}

/** Non-empty buckets in time order and error codes over the window (CR-001, CR-033). */
export interface StatsReadShape {
  points: StatsPointShape[];
  errorsByCode: { key: string; count: number }[];
}

/** Dashboard statistics from the search index (WP-504, REQ-API-011). */
export interface StatsSource {
  read(args: StatsArgs): Promise<StatsReadShape>;
}

/**
 * Writes the audit row of a change inside the source's transaction (REQ-API-008): the resolver
 * passes `(entry, tx) => ctx.audit.record(entry, { tx })`. `tx` is opaque to this package.
 */
export type RecordAudit = (entry: AuditEntry, tx?: unknown) => Promise<void>;

/** One keyset page: the items and whether more follow. */
export interface KeysetPage<T> {
  items: T[];
  hasNextPage: boolean;
}

/** `AuditFilter` with times as ISO strings; ids are UUIDs (the resolver checks). */
export interface AuditEventFilter {
  entityType?: string | null;
  entityId?: string | null;
  actorId?: string | null;
  action?: string | null;
  from?: string | null;
  to?: string | null;
}

/** What a scope names in the tenant (CR-090 open point 3); `partners` counts up to 501. */
export interface ScopeCheckShape {
  unknownPartnerIds: string[];
  unknownGroupIds: string[];
  partners: number;
}

/** A new API key as created: the record and its raw secret, shown once (REQ-SEC-005). */
export interface CreatedApiKey {
  apiKey: ApiKeyRec;
  secret: string;
}

/**
 * Members, API keys and the audit log of the request's tenant (WP-505). Every method sees only
 * that tenant (REQ-SEC-001); mutations audit through `record` in their own transaction.
 */
export interface AdminSource {
  getApiKeys(ids: readonly string[]): Promise<(ApiKeyRec | null)[]>;
  /** Members by user id, `first` of them after the user id `after`. */
  members(first: number, after: string | null): Promise<KeysetPage<MembershipRec>>;
  /**
   * Adds the membership or changes its role (Q-072). `userId` names a user who exists;
   * `requireMember` makes it change only an existing membership (`setRole`). Returns null when
   * `requireMember` is set and there is none. Throws CONFIG_INVALID, changing nothing, when the
   * change would leave the tenant without an admin (Q-833 follow-up).
   */
  setMembership(
    userId: string,
    role: Role,
    options: {
      requireMember: boolean;
      action: string;
      /** CR-090 (`inviteUser`): stored with the membership; absent leaves the scope unchanged. */
      scope?: MembershipScopeRec | null;
    },
    record: RecordAudit,
  ): Promise<MembershipRec | null>;
  /**
   * CR-090 (WP-807): sets or clears (null) the scope of an existing membership and audits it
   * with before and after images, in one transaction. Null when the user is not a member.
   * Throws CONFIG_INVALID, changing nothing, for an Admin or Developer membership.
   */
  setMemberScope(
    userId: string,
    scope: MembershipScopeRec | null,
    record: RecordAudit,
  ): Promise<MembershipRec | null>;
  /** CR-090: the ids of a scope the tenant does not have, and how many partners it reaches. */
  checkScope(scope: MembershipScopeRec): Promise<ScopeCheckShape>;
  /**
   * Deletes the membership of `userId` in the request's tenant and audits it with the before
   * image, in one transaction (WP-803, REQ-API-013). Returns the removed membership, or null
   * when the user is not a member. Throws CONFIG_INVALID, changing nothing, for the tenant's
   * last admin (#359). In the same transaction it revokes the user's live API keys in the
   * tenant and records one `revokeApiKey` entry per key (WP-841).
   */
  removeMember(userId: string, record: RecordAudit): Promise<MembershipRec | null>;
  /** Ids of the users with this email who have signed in once, across tenants (Q-072). */
  userIdsByEmail(email: string): Promise<string[]>;
  apiKeys(): Promise<ApiKeyRec[]>;
  /** Stores a random 32-byte key as a salted hash and returns the raw key once (REQ-SEC-005). */
  createApiKey(
    input: { name: string; scopes: string[]; createdById: string },
    record: RecordAudit,
  ): Promise<CreatedApiKey>;
  /** Sets `revokedAt` (once); null when the key does not exist in the tenant. */
  revokeApiKey(id: string, record: RecordAudit): Promise<ApiKeyRec | null>;
  /**
   * CR-041: sets the request tenant's `mfaRequired` setting and audits it with before and after
   * values; returns the tenant. The resolver has checked the role and the lock-out guard.
   */
  setTenantMfaRequired(required: boolean, record: RecordAudit): Promise<TenantRec>;
  /**
   * CR-094: sets the request tenant's `mcpPayloadAccess` setting and audits it with before and
   * after values; returns the tenant. The resolver has checked the role.
   */
  setTenantMcpPayloadAccess(enabled: boolean, record: RecordAudit): Promise<TenantRec>;
  /** Newest first, by `at` then `id`; `first` events after the event `after`. */
  auditEvents(
    filter: AuditEventFilter,
    first: number,
    after: { at: string; id: string } | null,
  ): Promise<KeysetPage<AuditEventRec>>;
}

/** What an invitation email names besides the link (CR-089 section 3). */
export interface InvitationMail {
  tenantName: string;
  inviterName: string;
}

/** An accepted invitation: the user's membership as it is now and its tenant. */
export interface AcceptedInvitation {
  invitation: InvitationRec;
  membership: MembershipRec;
  tenant: TenantRec;
}

/**
 * `record` for a change in a tenant the request did not choose: accepting an invitation audits
 * in the invitation's tenant, found by its token (REQ-SEC-008).
 */
export type RecordAuditIn = (entry: AuditEntry, tenantId: string, tx?: unknown) => Promise<void>;

/**
 * Email invitations (WP-804, CR-089, REQ-SEC-014). `list`, `create`, `resend` and `revoke` see
 * only the request's tenant (REQ-SEC-001); `preview` and `accept` find the invitation by token.
 */
export interface InvitationsSource {
  /** Not accepted and not revoked, expired ones included, newest first. */
  list(): Promise<InvitationRec[]>;
  /**
   * Stores an invitation for a lower-cased `email` with a new token, counts one email against
   * the tenant's daily limit, audits and sends the email, in one transaction. A UserError when
   * the email has a pending invitation or the daily limit is reached; nothing is stored or sent.
   */
  create(
    input: {
      email: string;
      role: Role;
      /** CR-090: copied to the membership on accept; null is the whole tenant. */
      scope: MembershipScopeRec | null;
      invitedById: string;
      mail: InvitationMail;
    },
    record: RecordAudit,
  ): Promise<SourceResult<InvitationRec>>;
  /** A new token and expiry, the old token void, and a new email; null when not pending. */
  resend(
    id: string,
    mail: InvitationMail,
    record: RecordAudit,
  ): Promise<SourceResult<InvitationRec> | null>;
  /** Voids a pending invitation; null when there is none with this id. */
  revoke(id: string, record: RecordAudit): Promise<InvitationRec | null>;
  /** For a usable token and the invited verified `email` (case ignored); null otherwise. */
  /**
   * WP-810 (REQ-SEC-014): with `onlyTenantId`, the caller signed in through that tenant's
   * provider, and an invitation of any other tenant is null too.
   */
  preview(
    token: string,
    email: string,
    onlyTenantId?: string,
  ): Promise<InvitationPreviewRec | null>;
  /**
   * Adds the membership (an existing one is left unchanged), marks the invitation accepted and
   * audits it, in one transaction; null, changing nothing, unless the token is usable by `user`.
   */
  accept(
    token: string,
    user: { id: string; email: string; onlyTenantId?: string },
    record: RecordAuditIn,
  ): Promise<AcceptedInvitation | null>;
}

/** `IdentityProviderInput` after the resolver's checks (CR-091). */
export interface IdentityProviderWrite {
  type: 'saml' | 'oidc';
  /** SAML metadata URL or OIDC issuer: https, without credentials. */
  url: string;
  /** OIDC only; both are present for OIDC and absent for SAML. */
  clientId: string | null;
  /** Write-only: passed to the IdentityProviderAdmin port, never stored, logged or audited. */
  clientSecret: string | null;
}

/**
 * The tenant's identity provider and email domains (WP-809, CR-091, REQ-SEC-016). Every method
 * but `signInOptions` sees only the request's tenant (REQ-SEC-001) and audits its change.
 */
export interface IdentityProvidersSource {
  get(): Promise<TenantIdentityProviderRec | null>;
  /** Creates or replaces the provider through the port under its generated name. */
  set(
    input: IdentityProviderWrite,
    record: RecordAudit,
  ): Promise<SourceResult<TenantIdentityProviderRec>>;
  setEnabled(
    enabled: boolean,
    record: RecordAudit,
  ): Promise<SourceResult<TenantIdentityProviderRec>>;
  /** Removes the provider and its domains; a UserError when there is none. */
  remove(record: RecordAudit): Promise<SourceResult<null>>;
  /** Claims a lower-cased, valid domain; claiming it again returns the claim unchanged. */
  claimDomain(
    domain: string,
    record: RecordAudit,
  ): Promise<SourceResult<TenantIdentityProviderRec>>;
  /** Verified only when the TXT record holds the claim's value and no tenant verified it. */
  verifyDomain(
    domain: string,
    record: RecordAudit,
  ): Promise<SourceResult<TenantIdentityProviderRec>>;
  /**
   * The provider name for a verified domain (`signInDomainOf`, '' for a non-email) whose provider
   * is enabled, or null; one lookup for any input.
   */
  signInOptions(domain: string): Promise<string | null>;
}

/** `ConfigScopeInput` with absent lists as empty ones; ids are UUIDs (the resolver checks). */
export interface ExportScope {
  all: boolean;
  partnerIds: readonly string[];
  channelIds: readonly string[];
  routeIds: readonly string[];
  ruleIds: readonly string[];
  grammarIds: readonly string[];
  mappingIds: readonly string[];
  codeListIds: readonly string[];
}
export type ExportScopeField = Exclude<keyof ExportScope, 'all'>;

/** An export: the new bundle, or the scope ids that are not entities of the tenant. */
export type ExportResult =
  { bundle: ConfigBundleRec } | { missing: { field: ExportScopeField; ids: string[] }[] };

/**
 * Config bundles of the request's tenant (WP-522, Q-076). Every method sees only that tenant
 * (REQ-SEC-001).
 */
export interface BundlesSource {
  /** The tenant's bundles, newest version first. */
  list(): Promise<ConfigBundleRec[]>;
  /**
   * Serializes the scoped configuration into a bundle archive, writes it once under
   * `t/<tenantId>/bundles/<bundleId>.zip` (REQ-BLOB-001), records the `config_bundle` row with the
   * next version and audits it through `record` in the same transaction.
   */
  exportConfig(scope: ExportScope, createdById: string, record: RecordAudit): Promise<ExportResult>;
  /** A GET URL for the bundle's archive, presigned for `ttlSeconds`. */
  downloadUrl(bundle: ConfigBundleRec, ttlSeconds: number): Promise<string>;
  /**
   * The diff that importing the staged bundle at `uploadKey` would apply
   * (`previewConfigImport`), or why the bundle cannot be imported. The key has been checked
   * against the tenant and purpose (`resolveUploadKey`).
   */
  previewImport(uploadKey: string): Promise<ConfigDiffRec | ImportInvalid>;
  /**
   * Recomputes the diff and, when it still hashes to `expectedDiffHash`, applies it in one
   * tenant transaction, audits it through `record`, publishes one config snapshot and returns
   * the completed run (Q-076 point 3). `stale` when the diff changed since the preview.
   * `published` is false when the import committed but its snapshot publish failed; the run is
   * then completed as `error` (SPEC-Q-217). A stale apply that had already stored test files
   * deletes them and says so in `rolledBack` (WP-719).
   */
  applyImport(
    uploadKey: string,
    expectedDiffHash: string,
    actorId: string,
    record: RecordAudit,
  ): Promise<
    { run: RunRec; published: boolean } | { stale: true; rolledBack?: string } | ImportInvalid
  >;
}

/**
 * Tenant alert rules (CR-042), kept in `tenant.settings`. Every change publishes a config
 * snapshot whose `alertRules` the runtime reads (REQ-ARC-006). A webhook URL goes only to the
 * SecretStore; the rules carry its reference, which the resolvers never return (REQ-CH-004).
 */
export interface AlertRulesSource {
  list(): Promise<AlertRule[]>;
  /**
   * Replaces the rules, already checked with `alertRulesSchema` and holding no reference. A
   * webhook rule keeps the stored reference of the rule with its name; the secrets of the
   * references no rule keeps are dropped.
   */
  set(rules: AlertRule[], record: RecordAudit): Promise<SourceResult<AlertRule[]>>;
  /** Stores the URL of the named webhook rule; the URL is already a valid http(s) URL. */
  setWebhook(name: string, url: string, record: RecordAudit): Promise<SourceResult<AlertRule[]>>;
}

/**
 * Event webhook subscriptions (CR-092), kept in `tenant.settings`. Every change publishes a
 * config snapshot (REQ-ARC-006). The URL and the signing secrets go only to the SecretStore value
 * at the subscription's ref; a new value is written under a new ref and the old one is deleted.
 */
export interface WebhooksSource {
  list(): Promise<WebhookSubscription[]>;
  /** Creates (no id) or updates a subscription; partner ids must be the tenant's. */
  upsert(
    input: WebhookSubscriptionWrite,
    record: RecordAudit,
  ): Promise<SourceResult<WebhookSubscription>>;
  /** Stores the URL, already a valid http(s) URL without credentials. */
  setUrl(id: string, url: string, record: RecordAudit): Promise<SourceResult<WebhookSubscription>>;
  /** A new signing secret, returned only here (REQ-SEC-005). */
  rotateSecret(
    id: string,
    record: RecordAudit,
  ): Promise<SourceResult<{ subscription: WebhookSubscription; secret: string }>>;
  /** Removes the subscription and deletes its secret ref (CR-088). */
  delete(id: string, record: RecordAudit): Promise<SourceResult<WebhookSubscription>>;
  /** Queues one test event; WP-813 delivers it. */
  sendTest(id: string): Promise<SourceResult<WebhookSubscription>>;
  /** The delivery log of subscription `id`, newest first (WP-813); `after` as `endCursor`. */
  deliveries(id: string, after: string | null, limit: number): Promise<WebhookDeliveryPage>;
}

/** A staged bundle that cannot be imported, and why (no payload content in the message). */
export interface ImportInvalid {
  invalid: string;
  /** The error code when it is not CONFIG_INVALID, such as AMBIGUOUS_TRANSLATION (Q-262). */
  code?: string;
}

/** Upload staging (REQ-API-005, Q-073). */
export interface UploadsSource {
  /**
   * A presigned PUT URL for a staging key, signed with the headers of `meta` (CR-025). The
   * filename is object metadata only, never part of the key. `meta` has the shape of the
   * BlobStore port's `PresignPutMeta`.
   */
  presignPut(key: string, ttlSeconds: number, meta: PresignPutMetaLike): Promise<string>;
  /**
   * The headers the URL for `key` is signed with, which the client must send; `presignPutHeaders`
   * of `meta` when absent. The `aws` store adds its retention tag header (Q-716).
   */
  headers?(key: string, meta: PresignPutMetaLike): Record<string, string>;
}

/**
 * The data-source seam: one sub-interface per area. WP-501 and WP-513 add identity and uploads;
 * WP-517 adds every other area with the batch methods the loaders need. WP-502 to WP-505 add
 * their own read and write methods, the real implementations, and move their resolvers off
 * `ctx.data`.
 */
/**
 * Archive and restore of the nine config item kinds, and where-used (WP-822, CR-087,
 * REQ-API-012). Each archive or restore is audited and publishes one config snapshot. Every
 * method answers null when the id names no item of the kind in the tenant.
 */
export interface ArchiveSource {
  /** Active and archived items that refer to the item. */
  usages(kind: ConfigKind, id: string): Promise<ConfigUsageRec[] | null>;
  /** Refused with IN_USE while an unarchived item refers to it; archiving twice changes nothing. */
  archive(kind: ConfigKind, id: string, record: RecordAudit): Promise<ArchivePayloadRec | null>;
  /** Refused with CONFLICT on a code or rule-tie collision; the item stays inactive. */
  restore(kind: ConfigKind, id: string, record: RecordAudit): Promise<ArchivePayloadRec | null>;
}

export interface Sources {
  identity: IdentitySource;
  partners: PartnersSource;
  channels: ChannelsSource;
  routes: RoutesSource;
  rules: RulesSource;
  grammars: GrammarsSource;
  mappings: MappingsSource;
  mappingTests: MappingTestsSource;
  codeLists: CodeListsSource;
  counters: CountersSource;
  runs: RunsSource;
  actions: ActionsSource;
  stats: StatsSource;
  admin: AdminSource;
  invitations: InvitationsSource;
  identityProviders: IdentityProvidersSource;
  bundles: BundlesSource;
  uploads: UploadsSource;
  alerts: AlertRulesSource;
  webhooks: WebhooksSource;
  archive: ArchiveSource;
}

/** Per-request DataLoaders, each over a batch method of its source (REQ-API-007). */
export interface Loaders {
  user: DataLoader<string, UserRec | null>;
  tenant: DataLoader<string, TenantRec | null>;
  partner: DataLoader<string, PartnerRec | null>;
  partnerGroup: DataLoader<string, PartnerGroupRec | null>;
  envelopeProfile: DataLoader<string, EnvelopeProfileRec | null>;
  /** Groups of a partner, keyed by partner id. */
  groupsOfPartner: DataLoader<string, PartnerGroupRec[]>;
  /** Envelope profiles of a partner, keyed by partner id. */
  envelopeProfilesOfPartner: DataLoader<string, EnvelopeProfileRec[]>;
  channel: DataLoader<string, ChannelRec | null>;
  route: DataLoader<string, RouteRec | null>;
  grammar: DataLoader<string, GrammarRec | null>;
  mapping: DataLoader<string, MappingRec | null>;
  mappingVersion: DataLoader<string, MappingVersionRec | null>;
  run: DataLoader<string, RunRec | null>;
  /** An artifact from the tracking store (REQ-TRK-005). */
  artifact: DataLoader<string, ArtifactRec | null>;
  /** The children of an artifact, keyed by parent id. */
  childrenOf: DataLoader<string, ArtifactRec[]>;
  /** Entries of a code list matching a search (`CodeList.entries`). */
  codeListEntries: DataLoader<CodeListEntriesKey, CodeListEntryRec[], string>;
}

/** A `CodeList.entries` request: the list and its search, if any. */
export interface CodeListEntriesKey {
  listId: string;
  search: string | null;
}

/** One `entriesOfLists` call per distinct search among the batched keys. */
async function entriesBatch(
  codeLists: CodeListsSource,
  keys: readonly CodeListEntriesKey[],
): Promise<CodeListEntryRec[][]> {
  const bySearch = new Map<string | null, number[]>();
  keys.forEach((k, i) => {
    bySearch.set(k.search, [...(bySearch.get(k.search) ?? []), i]);
  });
  const out: CodeListEntryRec[][] = keys.map(() => []);
  await Promise.all(
    [...bySearch].map(async ([search, at]) => {
      const found = await codeLists.entriesOfLists(
        at.map((i) => (keys[i] as CodeListEntriesKey).listId),
        search,
      );
      at.forEach((i, n) => {
        out[i] = found[n] ?? [];
      });
    }),
  );
  return out;
}

/** New loaders for one request; never share them between requests. */
export function createLoaders(sources: Sources): Loaders {
  const { identity, partners } = sources;
  return {
    user: new DataLoader((ids) => identity.getUsers(ids)),
    tenant: new DataLoader((ids) => identity.getTenants(ids)),
    partner: new DataLoader((ids) => partners.getPartners(ids)),
    partnerGroup: new DataLoader((ids) => partners.getPartnerGroups(ids)),
    envelopeProfile: new DataLoader((ids) => partners.getEnvelopeProfiles(ids)),
    groupsOfPartner: new DataLoader((ids) => partners.groupsOfPartners(ids)),
    envelopeProfilesOfPartner: new DataLoader((ids) => partners.envelopeProfilesOfPartners(ids)),
    channel: new DataLoader((ids) => sources.channels.getChannels(ids)),
    route: new DataLoader((ids) => sources.routes.getRoutes(ids)),
    grammar: new DataLoader((ids) => sources.grammars.getGrammars(ids)),
    mapping: new DataLoader((ids) => sources.mappings.getMappings(ids)),
    mappingVersion: new DataLoader((ids) => sources.mappings.getMappingVersions(ids)),
    run: new DataLoader((ids) => sources.runs.getRuns(ids)),
    artifact: new DataLoader((ids) => sources.runs.getArtifacts(ids)),
    childrenOf: new DataLoader((ids) => sources.runs.childrenOf(ids)),
    codeListEntries: new DataLoader((keys) => entriesBatch(sources.codeLists, keys), {
      cacheKeyFn: (k) => JSON.stringify([k.listId, k.search]),
    }),
  };
}

/** A nullable relation through a loader: null id, or a missing record, gives null. */
export function loadOrNull<T>(
  loader: DataLoader<string, T | null>,
  id: string | null,
): Promise<T | null> {
  return id === null ? Promise.resolve(null) : loader.load(id);
}

/** Records of a list relation through a loader, skipping ids that are missing. */
export async function loadAll<T>(
  loader: DataLoader<string, T | null>,
  ids: readonly string[],
): Promise<T[]> {
  const found = await loader.loadMany(ids);
  const records: T[] = [];
  for (const r of found) {
    if (r instanceof Error) throw r;
    if (r !== null) records.push(r);
  }
  return records;
}

/** A nullable user relation through the request's user loader. */
export function userOrNull(ctx: { loaders: Loaders }, id: string | null): Promise<UserRec | null> {
  return loadOrNull(ctx.loaders.user, id);
}
