# WP-504c: `dryRunRoute` against the current configuration
Phase: P5 · Packages: packages/engine (dry run), packages/graphql (routes schema module, sources, mock world), apps/api (source wiring) · Depends on: WP-504, WP-303, WP-305, WP-306
Requirements: REQ-API-004, REQ-SEC-001, REQ-ARC-006; section 13 `dryRunRoute`, `DryRunResult`, `DryRunOutput`; section 8 stages 2 to 4; section 15 role matrix (developer); WP-504 AC10, AC11 (dry-run half)

## Goal
`dryRunRoute(routeId, uploadKey)` stops returning a canned answer in the real API. It runs parse, translate and envelope for the uploaded sample against the tenant's current config snapshot. It returns the outputs and issues as `DryRunResult`, and it writes no tracking items, payload objects or queue messages (WP-504 deliverable, AC10). Developers use it to check a route before it goes live.

## Inputs
- WP-504 deliverable `dryRunRoute`, AC10, AC11 and AC12 (the developer role).
- Frozen `apps/api/schema.graphql`: `DryRunResult { ok, documents, outputs: [DryRunOutput!]!, issues: [ValidationIssue!]!, error: ArtifactError }`, `DryRunOutput { editype, messageType, toPartner, channel, filename, preview }`. None of these change.
- Engine stage code: `createProcessStage([ackMatch, translate, envelope])` (`packages/engine/src/registry.ts`), parse (`packages/engine/src/parse`), `createTranslateStep`, `createEnvelopeStep`, `selectOutboundLeg`. `ConfigSnapshots.current`. `ScriptRuntime` sessions.
- WP-513 `resolveUploadKey` with purpose `SAMPLE`, which is what the Routes screen uploads with (`apps/web/src/components/config/routes-screen.tsx`).
- Q-291 (this plan): control numbers, counters and mapping state during a dry run.

## Deliverables
- `packages/engine`: `dryRunRoute(deps, { tenantId, routeId, bytes, filename })` returns a plain result with `ok`, `documents`, `outputs` (editype, message type, partner and channel ids, rendered filename, preview text), `issues` and `error`. The engine depends on ports only. The function takes the adapters it may touch, and every write goes to scratch adapters that the caller passes in and throws away. Suggested approach: run the real stages over a fresh memory adapter set seeded with the tenant's current snapshot, so that parse, translate and envelope behave exactly as in a live run. The function sends no message to the real queue and writes nothing to the real tracking or blob store.
  - Control numbers, counters and `ctx` state reads and writes follow Q-291's reading: counters and state start empty in the scratch set, no real counter moves, and the result says so.
  - `preview` is the serialized output, cut to a documented size (suggested 64 KB per output), and is null for a binary output.
- `RoutesSource.dryRun(routeId, uploadKey)` (or the equivalent in `ctx.sources`). The resolver keeps `authScopes: { developer: true }`. The mock world keeps its current answer for `pnpm api:mock`.
- `apps/api`: the real source reads the upload through `resolveUploadKey`, loads the tenant's snapshot and calls the engine function with scratch adapters built from `@spur/adapters-local` memory adapters.
- An unknown route or another tenant's route returns `UserError { field: ["routeId"] }`. An upload key that does not resolve returns `UserError { field: ["uploadKey"] }`. A sample that fails to parse returns `ok: false` with `issues` and `error`, not a GraphQL error.

## Acceptance criteria
- [ ] AC1 (WP-504 AC10) `dryRunRoute` on an EDIFACT ORDERS sample for a route with one translation rule and one outbound leg returns `ok: true`, `documents` equal to the sample's document count, and one output per outbound file with editype, message type, partner, channel, filename and a non-empty preview.
- [ ] AC2 (WP-504 AC10) A dry run leaves the tracking store, the blob store and the job queue unchanged, as counted by spies on the real adapters. No counter value moves (Q-291).
- [ ] AC3 A sample with a syntax error returns `ok: false`, its `issues` and an `error` with the parse error code. A document with no translation rule returns `ok: false` with `error.code = NO_TRANSLATION`.
- [ ] AC4 Viewers and operators get `FORBIDDEN`, and developers can call it (section 15, WP-504 AC12).
- [ ] AC5 (WP-504 AC11, dry-run half) Tenant A cannot dry-run tenant B's route or use tenant B's upload key. The snapshot read and the upload read carry the principal's tenant only (REQ-SEC-001).
- [ ] AC6 Two dry runs of the same sample return the same result, so no state carries over between them.
- [ ] AC7 `pnpm api:mock` still serves `dryRunRoute`, and the Routes screen e2e test passes unchanged.

## Test plan
- Unit tests in `packages/engine/test/dry-run/` with the memory adapter set as the "real" adapters behind spies, a scratch memory set and the fixture grammars and mappings already in `packages/test-fixtures`.
- API tests in `apps/api/test/` for roles, tenant isolation and error mapping.
- Test names carry the ids, for example `WP-504 AC10 dryRunRoute writes nothing to the real stores`.

## Out of scope
- Delivering anything, and running the deliver stage. Merge batches: an output whose leg merges is shown as one unmerged output.
- Changes to the GraphQL schema or another frozen contract. If the result cannot be expressed in `DryRunResult`, raise a CR and stop.
- Route editor screen changes (WP-509).

## Size
About 1,000 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
