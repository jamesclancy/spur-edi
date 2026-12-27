import { createHash } from 'node:crypto';

// The fixed GraphQL operations the runner sends (WP-314, WP-608d). Each is a persisted document
// (REQ-API-006): the `aws` target sends its hash only, as the `spur` CLI does (WP-607), and
// persisted-documents.json lists them. `pnpm --filter @spur/holdout-runner manifest:update`
// rewrites that file after a change here; a unit test fails while they differ. Operation steps
// of a scenario (CR-037 section 9) are its own documents and are sent as they are (Q-867).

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

export const CHANNELS =
  'query HoldoutChannels { channels { id code name direction type settings } }';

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
