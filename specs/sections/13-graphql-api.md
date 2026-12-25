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
- REQ-API-010 Non-GraphQL endpoints: `POST /inbound/{tenant}/{channel}` (http-in, raw body), `GET /healthz`, `GET /readyz`.

* REQ-API-011 `artifacts` and `stats` read the search index. `artifact(id)`, `trace` and every action read and write the tracking store, so detail pages and actions see current state while the index catches up.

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

`inviteUser` (CR-039, REQ-SEC-013): Adds a membership for the one user whose verified email matches. A user without a verified email is never matched; the answer is `USER_NOT_FOUND`, the same as for an address nobody has signed in with.
