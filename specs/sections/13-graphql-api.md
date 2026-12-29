# 13. GraphQL API

One GraphQL endpoint serves the web console and the CLI; payload bytes never travel through it. The schema is written code-first with Pothos, emitted to `apps/api/schema.graphql`, committed, and frozen at Gate G0 except through change requests.

## Rules

- REQ-API-001 CI fails on breaking schema changes not covered by an approved change request (graphql-inspector diff against main).
- REQ-API-002 Lists use Relay connections with opaque cursors; page size 50 by default, 200 maximum.
- REQ-API-003 Users authenticate with OIDC bearer tokens. CLI and automation use API keys bound to a user and scopes. The scope-auth plugin checks the role matrix (section 15) on every field that reads payloads or changes state.
- REQ-API-004 Mutations return a payload type with `errors: [UserError!]!` for validation problems. Bulk mutations that take a list of ids report a per-item problem with `UserError.field = ["ids", "<index>"]`, the zero-based index of the id in the input list (Q-139). Auth and system failures are GraphQL errors with `extensions.code`: `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `RATE_LIMITED`, `INTERNAL`.
- REQ-API-005 Downloads and uploads use presigned URLs valid for 5 minutes. Uploads go to the inbox or tests prefix, then a mutation references the upload key.
- REQ-API-006 Production accepts only trusted documents (persisted operation hashes from the web app and CLI builds). Development allows ad-hoc queries and GraphiQL.
- REQ-API-007 DataLoader for every relation, depth limit 10, cost limit per operation.
- REQ-API-008 Every mutation writes an `audit_event` with before and after values, secrets redacted.
- REQ-API-009 Long operations (run route, bulk retry, reprocess, resend, config import) return a `Run` at once; clients poll `run(id)`.
- REQ-API-010 Non-GraphQL endpoints: `POST /inbound/{tenant}/{channel}` (http-in, raw body), `GET /healthz`, `GET /readyz`; from P8 also the synchronous endpoints of REQ-API-015.

* REQ-API-011 `artifacts` and `stats` read the search index. `artifact(id)`, `trace` and every action read and write the tracking store, so detail pages and actions see current state while the index catches up.


### P8 additions (from the P8 backlog)

These P8 requirements follow the spec owner's decisions of 2026-12-28 on Q-954 to Q-970 and CR-087 to CR-093. CR-094 (the MCP payload setting, Q-957) was approved the same day.

- REQ-API-012 Archive (entry 3, CR-087): channels, routes, translation rules, partners, partner groups, envelope profiles, grammars, mappings and code lists can be archived and restored by a Developer or Admin. An archived item is left out of list queries unless `includeArchived` is true, out of pickers, and out of the config snapshot; artifacts, traces and audit entries that name it still resolve. Archiving is refused with a `UserError` (code `IN_USE`) while an active item refers to it, and the answer lists the referring items; the `usages` query gives the same list before the user tries. Every archive and restore is audited (REQ-API-008) and publishes a snapshot.
- REQ-API-013 Member removal (entry 3, CR-087): `removeMember` deletes a membership, refuses to remove the last admin (the same rule as `setRole`), is audited, and takes effect on the removed user's next request. API keys the removed member created stop working at once (Q-071).
- REQ-API-014 Rate limits (entries 5 and 8): requests are counted per API key, and per user and tenant, in fixed one-minute windows. Over the limit the GraphQL API answers `RATE_LIMITED` with a `retryAfterSeconds` extension, and the REST endpoints answer `429` with `Retry-After`. The limits are deployment settings with defaults from Q-960; counting never logs or stores request content.
- REQ-API-015 Synchronous validate and translate (entry 5, Q-963): `POST /sync/{tenant}/validate` parses and validates a body against a named grammar and returns the validation issues; `POST /sync/{tenant}/translate` resolves the translation for the body as a route's dry run does (`dryRunRoute`) and returns the outputs or the issues. Both take an API key or a user token, follow the role matrix (section 15), refuse bodies over the Q-963 size limit with `413`, run within the Q-963 time limit, create no artifact, commit no counter or state write, and keep no payload. As in a dry run, counters and mapping state start empty (Q-291), so the outputs carry placeholder numbers and are for checking, not for sending. Each call is counted in metrics and the rate limit (REQ-API-014).
- REQ-API-016 Event webhooks (entry 6, CR-092, Q-961, Q-962): an Admin subscribes tenant URLs to document events (`received`, `translated`, `sent`, `acknowledged`, `failed`), optionally filtered by partner and message type. Events carry metadata only (artifact id, kind, direction, partner codes, message type, business and control refs, state, error code, time), never payload content or secrets. Deliveries are batched per subscription, signed (REQ-SEC-017), retried with backoff for up to 24 hours, delivered at least once and possibly out of order, and recorded in a delivery log kept 7 days. A failing subscription never delays processing or indexing.
- REQ-API-017 Invitations (entry 4, CR-089): `inviteUser` for an email that matches no user creates an invitation and sends an email with a single-use link (REQ-SEC-014). Admins list and revoke pending invitations; accepting one creates the membership with the invited role and scope.

### MCP server (from the P8 backlog, entry 8)

The MCP server (`apps/mcp`) lets AI assistants call Spur. It is a client of this API, not a second API: it holds no business logic and no database or AWS access of its own.

- REQ-MCP-001 Transports: stdio for local use beside the CLI, and streamable HTTP for a hosted server (Q-956). The protocol version is pinned, and the server refuses clients that negotiate another.
- REQ-MCP-002 Authentication (Q-954): the stdio server uses the caller's API key (`SPUR_API_KEY`, `SPUR_API_URL`, as the CLI does); the hosted server accepts only OAuth access tokens from the deployment's identity provider (ADR-010), checked for issuer, audience and expiry, so the tenant MFA policy applies (REQ-SEC-002). Neither takes a credential from tool input.
- REQ-MCP-003 Tenant scoping: every tool call is a GraphQL request made with the caller's credential, so the API builds the `Principal` and applies REQ-SEC-001, the role matrix and REQ-API-003 unchanged. No tool takes a tenant id; a hosted session is bound to one tenant when it starts.
- REQ-MCP-004 Operations: the server sends only persisted operations from its own manifest, which the API loads beside the web and CLI manifests (REQ-API-006). Payload fields, the fields that carry document content or a presigned URL to it (`Artifact.tree`, `Artifact.downloadUrl`, `ParseResult.tree`, `MappingTestCase.inputDownloadUrl`, `MappingTestCase.expectedDownloadUrl`, `MappingTestCaseResult.output`, `MappingTestCaseResult.diff`, `DryRunOutput.preview`, `ConfigBundle.downloadUrl` and `PresignedUpload.url`), appear only in the operations of payload tools, and the API resolves them on an MCP request only when the tenant has turned on MCP payload access and the role is Operator or above (REQ-MCP-010). A contract test fails the build if any operation can reach a payload field without that check (Q-957, CR-094).
- REQ-MCP-005 Read tools page like the API (50 by default, 200 at most) and return only the fields a tool documents.
- REQ-MCP-006 Partner-controlled text (file names, business and control refs, validation messages, error details) is returned inside a marked data block, never as instruction text, and tool descriptions say so.
- REQ-MCP-007 Write tools (Q-955) are limited to retry, reprocess and resend, need the Operator role or above, and run only after the human confirms the exact call through the client (MCP elicitation). A client without that capability gets the tool refused. Config, secrets, users, API keys, discard and run route are never tools.
- REQ-MCP-008 Audit (Q-959, Q-977): every tool call is audited in `audit_event` (action `mcp.tool_call`, the call id as entity id, the tool name, the principal, the operation and the outcome, never arguments that hold partner text), in addition to the mutation audit of write tools. The first request of a call writes the entry; each later request writes a continuation row with the same call id, so the table stays append-only and the audit log groups a call's rows by call id.
- REQ-MCP-009 Rate limits: tool calls count against REQ-API-014; the hosted server also limits calls per session.
- REQ-MCP-010 Payload content (artifact trees, file contents, parse results) is returned through the MCP server only when the tenant's `mcpPayloadAccess` setting is on (off by default) and only to Operator and above (Q-957, CR-094). The API enforces this on every request it identifies as an MCP request (MCP headers, an MCP manifest document, or a token of the MCP app client), so the hosted server never relies on its client. Each payload read is audited like a download (REQ-SEC-008); at most 256 KiB of payload text is returned per tool result; presigned URLs are never passed to the model; turning the setting off takes effect on the next request.

## Schema outline

```graphql
scalar DateTime
scalar JSON

enum Role { ADMIN DEVELOPER OPERATOR VIEWER }
enum Editype { EDIFACT X12 XML JSON CSV FIXED RAW }
enum Direction { IN OUT }
enum ArtifactKind { FILE DOCUMENT }
enum ArtifactStage { RECEIVED PARSED TRANSLATED ENVELOPED SENT }
enum ArtifactStatus { QUEUED PROCESSING OK ERROR DISCARDED SUPERSEDED }
enum AckState { NONE EXPECTED ACCEPTED PARTIAL REJECTED OVERDUE }
enum RunTrigger { SCHEDULE EVENT MANUAL RETRY REPROCESS RESEND }

type Query {
  me: Me!
  partners(filter: PartnerFilter, first: Int, after: String): PartnerConnection!
  partner(id: ID!): Partner
  channels(direction: Direction): [Channel!]!
  routes: [Route!]!
  translationRules(filter: RuleFilter): [TranslationRule!]!
  resolveTranslation(input: ResolveTranslationInput!): TranslationResolution!
  grammars(editype: Editype, search: String): [Grammar!]!
  grammar(id: ID!): Grammar
  mappings(search: String): [Mapping!]!
  mapping(id: ID!): Mapping
  codeLists: [CodeList!]!
  codeList(id: ID!): CodeList
  counters(prefix: String): [Counter!]!
  artifacts(filter: ArtifactFilter!, first: Int, after: String): ArtifactConnection!
  artifact(id: ID!): Artifact
  trace(artifactId: ID!): Trace!
  runs(filter: RunFilter, first: Int, after: String): RunConnection!
  run(id: ID!): Run
  stats(from: DateTime!, to: DateTime!, bucket: StatsBucket!): Stats!
  egressAddresses: [String!]!
  auditEvents(filter: AuditFilter, first: Int, after: String): AuditEventConnection!
  members(first: Int, after: String): MembershipConnection!
  apiKeys: [ApiKey!]!
  configBundles: [ConfigBundle!]!
}

type Mutation {
  upsertPartner(input: PartnerInput!): PartnerPayload!
  deletePartner(id: ID!): DeletePayload!
  upsertPartnerGroup(input: PartnerGroupInput!): PartnerGroupPayload!
  upsertEnvelopeProfile(input: EnvelopeProfileInput!): EnvelopeProfilePayload!
  upsertChannel(input: ChannelInput!): ChannelPayload!
  setChannelSecret(channelId: ID!, secret: JSON!): ChannelPayload!
  testChannel(id: ID!): ChannelTestResult!
  upsertRoute(input: RouteInput!): RoutePayload!
  dryRunRoute(routeId: ID!, uploadKey: String!): DryRunResult!
  upsertTranslationRule(input: TranslationRuleInput!): TranslationRulePayload!
  saveGrammarDraft(input: GrammarInput!): GrammarPayload!
  publishGrammar(id: ID!): GrammarPayload!
  parseSample(grammarId: ID!, uploadKey: String!): ParseResult!
  saveMappingDraft(input: MappingDraftInput!): MappingPayload!
  upsertMappingTestCase(input: MappingTestCaseInput!): MappingTestCasePayload!
  testMapping(mappingId: ID!, draft: Boolean!): MappingTestReport!
  publishMapping(mappingId: ID!, notes: String, overrideReason: String): MappingPayload!
  upsertCodeList(input: CodeListInput!): CodeListPayload!
  importCodeListCsv(codeListId: ID!, uploadKey: String!, mode: ImportMode!): CodeListPayload!
  resetCounter(key: String!, value: Int!, confirm: String!): CounterPayload!
  createUpload(purpose: UploadPurpose!, filename: String!): PresignedUpload!
  submitInbound(channelId: ID!, uploadKey: String!): RunPayload!
  runRoute(routeId: ID!): RunPayload!
  retryArtifacts(ids: [ID!]!): RunPayload!
  reprocessArtifacts(ids: [ID!]!): RunPayload!
  resendArtifacts(ids: [ID!]!, channelId: ID): RunPayload!
  discardArtifacts(ids: [ID!]!, reason: String!): BulkPayload!
  exportConfig(scope: ConfigScopeInput!): ConfigBundlePayload!
  previewConfigImport(uploadKey: String!): ConfigDiff!
  applyConfigImport(uploadKey: String!, expectedDiffHash: String!): RunPayload!
  inviteUser(email: String!, role: Role!): MembershipPayload!
  setRole(userId: ID!, role: Role!): MembershipPayload!
  createApiKey(name: String!, scopes: [String!]!): ApiKeySecret!
  revokeApiKey(id: ID!): DeletePayload!
}

type Artifact {
  id: ID!, kind: ArtifactKind!, direction: Direction!, stage: ArtifactStage!, status: ArtifactStatus!
  editype: Editype, messageType: String, fromPartner: Partner, toPartner: Partner
  businessRef: String, controlRef: String, test: Boolean!, filename: String, byteSize: Int
  route: Route, channel: Channel, run: Run!, mappingVersion: MappingVersion
  error: ArtifactError, ackState: AckState!, ackDueAt: DateTime
  parents: [Artifact!]!, children: [Artifact!]!, events: [ArtifactEvent!]!
  downloadUrl: String!         # presigned, audited
  tree: JSON                   # documents only
  createdAt: DateTime!, updatedAt: DateTime!
}

input ArtifactFilter {
  kind: ArtifactKind, direction: Direction, stage: [ArtifactStage!], status: [ArtifactStatus!]
  partnerId: ID, routeId: ID, channelId: ID, messageType: String
  businessRef: String, controlRef: String, filename: String, test: Boolean
  ackState: [AckState!], from: DateTime!, to: DateTime!
}

type Trace { root: Artifact!, nodes: [Artifact!]!, edges: [TraceEdge!]! }
type UserError { field: [String!], code: String!, message: String! }
```

The planner expands every type referenced above into full definitions in WP-008. Field names above are binding.

`inviteUser` (CR-039, CR-089, REQ-SEC-013): Adds a membership for the one user whose verified email matches. A user without a verified email is never matched. When no verified user matches, it creates an invitation and emails its link (CR-089, WP-804); a second invite of an email whose invitation is still pending is a `CONFLICT` UserError, and an expired one is replaced (Q-1014).
