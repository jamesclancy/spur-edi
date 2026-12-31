import { createHash } from 'node:crypto';

// The fixed GraphQL operations the runner sends (WP-314, WP-608d). Each is a persisted document
// (REQ-API-006): the `aws` target sends its hash only, as the `spur` CLI does (WP-607), and
// persisted-documents.json lists them. `pnpm --filter @spur/holdout-runner manifest:update`
// rewrites that file after a change here; a unit test fails while they differ. The operator
// actions of `action` steps (CR-037 section 9) are fixed runner operations too, here since
// WP-608g: CR-065's recorded decision replaced Q-867 point 2, so no operation is sent as text on
// `aws`, where a production-mode API accepts persisted documents only.

export const UPLOAD = `mutation HoldoutUpload {
  createUpload(purpose: CONFIG_BUNDLE, filename: "bundle.zip") { uploadKey url headers }
}`;

export const PREVIEW =
  'mutation HoldoutPreview($key: String!) { previewConfigImport(uploadKey: $key) { diffHash } }';

export const APPLY = `mutation HoldoutApply($key: String!, $hash: String!) {
  applyConfigImport(uploadKey: $key, expectedDiffHash: $hash) {
    run { id status } errors { code field }
  }
}`;

export const RUN = 'query HoldoutRun($id: ID!) { run(id: $id) { id status } }';

/**
 * The tenant's channels, with the health fields `expect.channels` reads (CR-065 decision point 2,
 * WP-608g): `lastSuccessAt`, `consecutiveFailures`, `lastErrorCode`.
 */
export const CHANNELS = `query HoldoutChannels {
  channels {
    id code name direction type settings lastSuccessAt consecutiveFailures lastErrorCode
  }
}`;

export const SECRET = `mutation HoldoutSecret($id: ID!, $secret: JSON!) {
  setChannelSecret(channelId: $id, secret: $secret) { errors { code field } }
}`;

export const BIND = `mutation HoldoutBind($input: ChannelInput!) {
  upsertChannel(input: $input) { channel { settings } errors { code field } }
}`;

/** A key for a role below admin, made by the scenario's admin (Q-071 caps it at that role). */
export const ROLE_KEY = `mutation HoldoutRoleKey($name: String!, $scopes: [String!]!) {
  createApiKey(name: $name, scopes: $scopes) { secret errors { code field } }
}`;

/** The search index's page of the tenant's artifacts (REQ-API-011): ids only. */
export const ARTIFACT_IDS = `query HoldoutArtifactIds($filter: ArtifactFilter!, $after: String) {
  artifacts(filter: $filter, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    edges { node { id } }
  }
}`;

/** One artifact from the tracking store (REQ-API-011); event messages are never read. */
export const ARTIFACT = `query HoldoutArtifact($id: ID!, $events: Boolean!) {
  artifact(id: $id) {
    id kind direction stage status ackState ackDueAt filename messageType businessRef controlRef
    channel { id }
    error { code tenantCode }
    events @include(if: $events) { level code data }
  }
}`;

/** The lineage of an artifact from the tracking store (REQ-API-011): ids only. */
export const TRACE = `query HoldoutTrace($id: ID!) {
  trace(artifactId: $id) { nodes { id } }
}`;

/** Every channel with the fields `upsertChannel` takes, to deactivate it as read (WP-608f). */
export const CLEANUP_CHANNELS = `query HoldoutCleanupChannels {
  channels { id code name direction type settings scheduleCron timezone filenameTemplate archive active }
}`;

/** The tenant's API keys, to revoke them when the scenario ends (WP-608f). */
export const API_KEYS = 'query HoldoutApiKeys { apiKeys { id name revokedAt } }';

export const REVOKE_KEY = `mutation HoldoutRevokeKey($id: ID!) {
  revokeApiKey(id: $id) { deletedId errors { code field } }
}`;

/** The tenant's runs from `from` on (REQ-API-011, CR-065 section 6): `expect.runs` on `aws`. */
export const RUNS = `query HoldoutRuns($filter: RunFilter!, $after: String) {
  runs(filter: $filter, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    edges { node { trigger status route { code } } }
  }
}`;

// The section 13 mutations of `action` steps (CR-037 section 9, Q-882: all seven), and the
// lookups by code; each call still passes the API's role rules as the scenario's member.
const ACTION_RUN = 'run { id status } errors { code }';

export const ACTION_RETRY = `mutation HoldoutRetry($ids: [ID!]!) {
  retryArtifacts(ids: $ids) { ${ACTION_RUN} }
}`;

export const ACTION_REPROCESS = `mutation HoldoutReprocess($ids: [ID!]!) {
  reprocessArtifacts(ids: $ids) { ${ACTION_RUN} }
}`;

export const ACTION_RESEND = `mutation HoldoutResend($ids: [ID!]!, $channelId: ID) {
  resendArtifacts(ids: $ids, channelId: $channelId) { ${ACTION_RUN} }
}`;

export const ACTION_DISCARD = `mutation HoldoutDiscard($ids: [ID!]!, $reason: String!) {
  discardArtifacts(ids: $ids, reason: $reason) { affected errors { code } }
}`;

export const ACTION_RUN_ROUTE = `mutation HoldoutRunRoute($id: ID!) {
  runRoute(routeId: $id) { ${ACTION_RUN} }
}`;

export const ACTION_PUBLISH = `mutation HoldoutPublish($id: ID!) {
  publishMapping(mappingId: $id) { mapping { id } errors { code } }
}`;

export const ACTION_TEST_CHANNEL =
  'mutation HoldoutTestChannel($id: ID!) { testChannel(id: $id) { ok errorCode } }';

/** The run an action started, polled until it ends. */
export const ACTION_RUN_POLL = 'query HoldoutActionRun($id: ID!) { run(id: $id) { id status } }';

export const ROUTE_IDS = 'query HoldoutRoutes { routes { id code } }';
export const MAPPING_IDS = 'query HoldoutMappings { mappings { id code } }';
export const CHANNEL_IDS = 'query HoldoutChannelIds { channels { id code } }';

/** The documents of `action` steps (WP-608g). */
export const ACTION_DOCUMENTS: readonly string[] = [
  ACTION_RETRY,
  ACTION_REPROCESS,
  ACTION_RESEND,
  ACTION_DISCARD,
  ACTION_RUN_ROUTE,
  ACTION_PUBLISH,
  ACTION_TEST_CHANNEL,
  ACTION_RUN_POLL,
  ROUTE_IDS,
  MAPPING_IDS,
  CHANNEL_IDS,
];

// The webhook subscriptions of set E (CR-093 section 2, WP-837): made, pointed at the webhook
// twin and given a secret before the first step, deleted when the scenario ends.

/** The tenant's partners by code, for a subscription's `partnerCodes`. */
export const PARTNER_IDS = `query HoldoutPartners($after: String) {
  partners(first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    edges { node { id code } }
  }
}`;

export const WEBHOOK_CREATE = `mutation HoldoutWebhookCreate($input: WebhookSubscriptionInput!) {
  upsertWebhookSubscription(input: $input) { subscription { id } errors { code field } }
}`;

export const WEBHOOK_URL = `mutation HoldoutWebhookUrl($id: ID!, $url: String!) {
  setWebhookUrl(id: $id, url: $url) { subscription { id } errors { code field } }
}`;

/** The secret shows in this answer only (Q-962); the runner keeps it in memory. */
export const WEBHOOK_SECRET = `mutation HoldoutWebhookSecret($id: ID!) {
  rotateWebhookSecret(id: $id) { secret errors { code field } }
}`;

export const WEBHOOK_DELETE = `mutation HoldoutWebhookDelete($id: ID!) {
  deleteWebhookSubscription(id: $id) { deletedId errors { code field } }
}`;

// The `mcp` steps of set E (CR-093 section 5, WP-837b): a key per role for the scenario, revoked
// when it ends; the tenant's MCP payload setting (CR-094); and the tool-call audit (Q-959).

/** A key of one role for the stdio MCP server; its id, so it is revoked when the scenario ends. */
export const MCP_KEY = `mutation HoldoutMcpKey($name: String!, $scopes: [String!]!) {
  createApiKey(name: $name, scopes: $scopes) { apiKey { id } secret errors { code field } }
}`;

export const MCP_PAYLOAD_ACCESS = `mutation HoldoutMcpPayloadAccess($enabled: Boolean!) {
  setTenantMcpPayloadAccess(enabled: $enabled) { tenant { mcpPayloadAccess } errors { code field } }
}`;

/** The tenant's `mcp.tool_call` entries: ids, call ids, and the tool and continuation flag only. */
export const MCP_AUDIT = `query HoldoutMcpAudit($filter: AuditFilter!, $after: String) {
  auditEvents(filter: $filter, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    edges { node { id entityId after } }
  }
}`;

export const DOCUMENTS: readonly string[] = [
  UPLOAD,
  PREVIEW,
  APPLY,
  RUN,
  CHANNELS,
  SECRET,
  BIND,
  ROLE_KEY,
  ARTIFACT_IDS,
  ARTIFACT,
  TRACE,
  CLEANUP_CHANNELS,
  API_KEYS,
  REVOKE_KEY,
  RUNS,
  ...ACTION_DOCUMENTS,
  PARTNER_IDS,
  WEBHOOK_CREATE,
  WEBHOOK_URL,
  WEBHOOK_SECRET,
  WEBHOOK_DELETE,
  MCP_KEY,
  MCP_PAYLOAD_ACCESS,
  MCP_AUDIT,
];

/** `sha256:<hex>` of a document's text, the id the API's manifests are keyed by (Q-581). */
export const documentId = (text: string): string =>
  `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;

/** Document text to its persisted id. */
export const PERSISTED: ReadonlyMap<string, string> = new Map(
  DOCUMENTS.map((text) => [text, documentId(text)]),
);

/** The manifest as the API loads it: `{ "sha256:<hex>": "<document>" }`. */
export function persistedManifest(): Record<string, string> {
  return Object.fromEntries([...PERSISTED].map(([text, id]) => [id, text]));
}
