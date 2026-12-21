# WP-504: Monitoring resolvers and actions
Phase: P5 · Packages: packages/graphql (artifacts, runs, stats areas), apps/api (source wiring) · Depends on: WP-501, WP-011, WP-303, WP-309, WP-312
Requirements: REQ-API-002, REQ-API-005, REQ-API-008, REQ-API-009, REQ-API-011, REQ-TRK-005, REQ-SRCH-002, REQ-ENG-001, REQ-SEC-001, REQ-SEC-008, REQ-BLOB-004, REQ-BLOB-005; section 8 "Run modes" and status table; CR-001; section 15 role matrix

## Goal
Operators watch and fix flows through the real API. Lists, filters and dashboard numbers come from the search index. Artifact detail, trace and every action read and write the tracking store, so a detail page or an action always sees current state while the index catches up (REQ-API-011). Retry, reprocess, resend, run route and inbound submission start engine runs through the WP-309 run functions and return a `Run` at once (REQ-API-009). Discard moves artifacts to `discarded` with a reason. Every payload download and every resend or discard is audited.

## Inputs
- Section 8 (run modes, status table, error codes), section 7 (tracking items, search index, object layout, REQ-BLOB-004, REQ-BLOB-005), section 13 (REQ-API-005, 009, 011), section 15.
- WP-501: context, `sources` seam, loaders, `ctx.audit`, `resolveUploadKey`, scope-auth.
- WP-011: `SearchIndex` query builder and adapters (`query`, `aggregate`, `errorsByCode` per CR-001). WP-312: indexer.
- WP-010 and WP-003: `TrackingStore` (`getArtifact`, `listChildren`, `listEvents`, `getRun`, `getRunCounts`, `transitionStatus`).
- WP-303: `.cdx` chunk reader, for `Artifact.tree`. WP-309: run functions for manual, retry, reprocess and resend runs.
- Open: Q-026 (reference match mode, error code for invalid search input), Q-073 (upload staging), Q-078 (reads the frozen ports cannot serve: runs list, `Stats` fields).

## Deliverables
- Sources in `apps/api/src/sources/` and resolvers in `packages/graphql/src/schema/{runs,stats}.ts` moved onto `ctx.sources`. Mock sources keep serving `pnpm api:mock`.
- `artifacts(filter, first, after)`: maps the GraphQL `ArtifactFilter` to the port filter and pages through `SearchIndex.query` (REQ-API-011, REQ-API-002). Relations (`fromPartner`, `toPartner`, `route`, `channel`, `run`, `mappingVersion`) go through the WP-501 loaders.
- `artifact(id)`, `Artifact.events`, `Artifact.parents`, `Artifact.children`: read the tracking store only (REQ-TRK-005).
- `trace(artifactId)`: walks to the root inbound file through `parentIds`, then breadth-first through `listChildren`, returning `root`, `nodes` and `edges` from the tracking store. The walk is bounded (configurable node cap) and reports truncation through the GraphQL error `extensions` or a documented limit.
- `Artifact.tree`: documents only. Reads the document's record from its chunk object with one ranged GET (REQ-BLOB-005). Needs the operator role.
- `Artifact.downloadUrl`: a presigned GET valid for 300 seconds for the artifact's blob or byte range. Each call writes an audit event `artifact.download` (REQ-API-005, REQ-SEC-008). Needs the operator role.
- `run(id)` and `Run.counts` from the tracking store (`getRun`, `getRunCounts`). `runs(filter, first, after)` per Q-078.
- `stats(from, to, bucket)`: from `SearchIndex.aggregate`, mapped to `Stats` per Q-078. `errorsByCode` from CR-001's `StatsResult.errorsByCode`.
- Actions, each a thin call into WP-309 and each returning `RunPayload` at once (REQ-API-009):
  - `runRoute(routeId)`: manual run of the route's inbound channels.
  - `submitInbound(channelId, uploadKey)`: manual run for one uploaded file (`resolveUploadKey` with purpose `INBOUND`).
  - `retryArtifacts(ids)`: `error` to `queued` at the failed stage.
  - `reprocessArtifacts(ids)`: inbound files only; old descendants become `superseded`, restart at parse.
  - `resendArtifacts(ids, channelId)`: sent outbound files only; same bytes, optionally another outbound channel of the tenant. Audited.
  - `discardArtifacts(ids, reason)`: `queued` or `error` to `discarded` through `transitionStatus`, with an event carrying the reason. Returns `BulkPayload.affected`. Audited.
  - `dryRunRoute(routeId, uploadKey)`: runs parse, translate and envelope for the uploaded sample against the current configuration, without writing tracking items, payload objects or queue messages, and returns `DryRunResult`. Needs the developer role.
- Per-id problems in bulk actions (unknown id, wrong status, wrong kind) return `UserError`s with `field: ["ids", "<index>"]`. Valid ids still proceed.

## Acceptance criteria
- [ ] AC1 Every field of `ArtifactFilter` narrows `artifacts` as the WP-011 query builder does, tested with seeded index documents. Page size defaults to 50 and is capped at 200 (REQ-API-011, REQ-API-002).
- [ ] AC2 An artifact updated in the tracking store but not yet re-indexed shows its new status through `artifact(id)` and `trace`, and its old status through `artifacts` (REQ-API-011, REQ-TRK-005).
- [ ] AC3 `trace` on a document returns the root inbound file and every descendant with correct edges, for a fixture lineage of file, document, translated document and outbound file.
- [ ] AC4 `stats` returns hourly and daily series and totals. Every field that Q-078 maps to a port result matches counts computed from the seeded documents, including `errorsByCode` (CR-001, Q-078).
- [ ] AC5 `retryArtifacts` on `error` artifacts returns a `Run` with trigger `RETRY` immediately and moves each to `queued` at its failed stage. On an `ok` artifact it returns a `UserError` for that id and leaves it unchanged (section 8, REQ-ENG-001, REQ-API-009).
- [ ] AC6 `reprocessArtifacts` returns a `Run` with trigger `REPROCESS`, and the old descendants become `superseded`. `resendArtifacts` returns trigger `RESEND`, and with `channelId` it targets that channel. `runRoute` and `submitInbound` return trigger `MANUAL` (section 8 run modes, REQ-API-009).
- [ ] AC7 `discardArtifacts` moves `queued` and `error` artifacts to `discarded`, records the reason as an event and an audit event, and returns `affected`. Artifacts in other statuses get a `UserError` (section 8 status table, REQ-SEC-008).
- [ ] AC8 Each `downloadUrl` resolution writes one audit event and returns a URL valid for 300 seconds. Viewers get `FORBIDDEN` on `downloadUrl` and `tree` (REQ-API-005, REQ-SEC-008, section 15).
- [ ] AC9 `tree` reads one record with one ranged GET, counted by a blob-store spy (REQ-BLOB-004, REQ-BLOB-005).
- [ ] AC10 `dryRunRoute` on a sample returns outputs and issues, and leaves the tracking store, blob store and job queue unchanged, as counted by spies.
- [ ] AC11 Cross-tenant: tenant A cannot list, read, trace, download, act on or dry-run tenant B's artifacts, runs or routes. Every query path passes the tenant id to the search index and tracking store from the principal only (REQ-SEC-001, REQ-SRCH-002).
- [ ] AC12 Viewers get `FORBIDDEN` on every action. Operators can call every action except `dryRunRoute` (section 15).

## Test plan
- Unit tests with memory tracking store, memory search index, memory blob store, memory queue and the WP-309 run functions (AC1 to AC12).
- One integration test with OpenSearch and DynamoDB Local containers for AC1, AC2 and AC4, tagged integration.
- Test names carry ids, for example `REQ-API-011 artifact(id) reads the tracking store`.

## Out of scope
- New ports, port methods or schema fields. Q-078 decides the runs and stats sources. If it is still open, follow its reading, raise the CR it proposes, and deliver the rest of this package.
- Engine behaviour of the runs themselves (P3).
- Monitoring screens (WP-507, WP-508).

## Size
If the diff will clearly exceed about 1,500 changed lines, deliver the read side first (AC1 to AC4, AC8, AC9, AC11), then stop and report, so the planner can split the actions into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
