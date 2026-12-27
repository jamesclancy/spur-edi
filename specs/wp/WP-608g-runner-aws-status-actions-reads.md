# WP-608g: Holdout runner on `aws`: status answers, `s3` twin, operator actions and reads
Phase: P6 · Packages: apps/api (`schema.graphql`: the two `Channel` fields of CR-065 decision point 2 only, the channel resolver in `src/sources/channels.ts`, tests), tools/holdout-runner (`src/aws/`, `src/actions.ts`, `src/documents.ts`, `persisted-documents.json`, `src/faults.ts` and `src/steps.ts` target rules, the capability table of WP-608f, README, tests); docs/runbooks (`g6-verification.md` G6-08 and G6-09, by the builder) · Depends on: WP-608f, WP-608d, WP-608c, WP-408c, WP-314h, WP-314l
Requirements: section 17 "Holdout scenarios" and "Phase gates" (G6); REQ-API-006, REQ-API-009, REQ-API-011; REQ-SEC-001; REQ-CH-009, REQ-CH-011, REQ-CH-012; CR-037 sections 9, 11 and 13; CR-065 sections 2, 3 (`s3`) and 6, decision points 2 and 3, "Recorded decision"; Q-867, Q-882, Q-884

> CR-065 was approved on 2026-12-27. This package applies its sections 2 (status faults on `aws`),
> 3 for `s3`, and 6 (observations on `aws`); decision point 2 (add `consecutiveFailures: Int!` and
> `lastErrorCode: String` to `Channel` in `apps/api/schema.graphql`, exactly as CR-065 states, and
> read them); decision point 3 (archives read with the operator's credentials, limited to the
> scenario tenant's prefix, no new query); and its recorded decision (operator actions as the
> runner's own persisted documents, replacing Q-867 point 2). Q-882 and Q-884 were answered the same
> day with their proposed readings.

## Goal
On `--target aws`: a `fault` step with `mode: status` (or `clear`) on an `http-out` channel makes
the staging HTTP twin answer a given status on that channel's capture path, always or for the
next N requests, and is cleared when the scenario ends, so a scenario can prove that a refusal is
final or that a retry recovers; the `s3` twin works against a staging twin bucket; `action` steps
(`retry`, `reprocess`, `resend` and the other CR-037 actions, Q-882) run because their documents
are the runner's own persisted operations; and `expect.runs`, `expect.channels` and
`expect.archives` are read on staging. Each is proven offline against the local API as the
stand-in remote target; nothing deploys.

## Inputs
- WP-608f: the capability table, config twin section, token values, clean-up hook.
- WP-408c: the partner simulator's `PUT /_captures/behaviour` (status 200 to 599, `times` or
  always, by path prefix) and its local driver in `src/local/fault-control.ts`.
- WP-314l: `src/actions.ts` (`MUTATIONS`, `LISTS`, role keys); WP-314h: `src/observations.ts`,
  the `Session` reads `runs`, `channelHealth`, `archives`; `src/local/archives.ts`
  (`s3ArchiveStore`).
- `src/local/twins/s3.ts`; `@spur/adapters-aws` `createAwsS3ClientFactory` (the only AWS SDK path,
  AGENTS.md).
- GraphQL (frozen; this package changes only the two `Channel` fields CR-065 decision point 2
  approved): `runs(filter, first, after)` with `trigger`, `status`,
  `route { code }`; `Channel.lastSuccessAt`; the section 13 action mutations.

## Deliverables
1. **Status faults on `aws`** (`src/faults.ts`, `src/steps.ts`, `src/aws/target.ts`). `fault`
   steps with `fault: channel` and `mode: status` or `clear` on an `http-out` channel are allowed
   on `aws`; the session sets and clears the behaviour on the configured HTTP twin
   (`twins.http.url`) for the channel's exact capture path, with the existing local driver's code.
   Every status fault ends with the scenario, pass or fail, before the WP-608f clean-up. All other
   faults keep `not available on target aws`; the capability table reflects the split.
2. **Operator actions as persisted documents** (`src/actions.ts`, `src/documents.ts`). The action
   mutations and the code lookups move into `DOCUMENTS`, so `persisted-documents.json` lists them
   (`manifest:update`); on `aws` they are sent by id only, as every other runner operation. The
   "sent as text" path of Q-867 point 2 is removed; the documents' comments say why. Role keys stay
   as WP-608d made them.
3. **Runs** (`src/aws/`). `Session.runs` on `aws` pages `runs` from one day before the scenario
   start (the `artifacts` window) and maps `trigger`, `status` and `route.code` to `RunView`.
4. **Channel health** (CR-065 decision point 2). In `apps/api`, `Channel` gains exactly
   `consecutiveFailures: Int!` and `lastErrorCode: String`, resolved from the same health entry as
   `lastSuccessAt` (`src/sources/channels.ts`, `state.getHealth`); no other schema change. The
   emitted SDL and API report are regenerated. `Session.channelHealth` on `aws` reads the three
   fields through the channels document, extended, so `failures`, `lastSuccess` and `errorCode` all
   run on `aws`.
5. **Archives** (CR-065 decision point 3, as approved). Config
   `archives: { bucket, region }`, production-guarded. `Session.archives` on `aws` lists and reads
   `t/<tenantId>/archive/<channelId>/` of the scenario's own tenant in that bucket with the
   operator's credentials through `s3ArchiveStore`; the store wrapper refuses any key outside that
   prefix.
6. **`s3` twin on `aws`.** Config `twins.s3: { bucket, region }`; tokens `{twin.bucket}` and
   `{twin.region}`; the `s3` driver signs with the operator's default credential chain (no
   `endpoint`). Drops, reads and clean-up touch only keys under a prefix containing the scenario
   token, else setup fails naming the channel (CR-065 section 3).
7. **README and runbook.** README "The aws target" lists what is now available and the operator
   permissions of Q-884 for `s3` and archives. The builder updates G6-09 ("Set D holds no `action`
   steps" no longer holds) and notes in G6-08 that the staging API must be deployed with the
   regenerated manifest before set D. This planner leaves the runbook to the builder.

## Acceptance criteria
- [ ] AC1 Integration test (stand-in): a fixture scenario written by the test, outside the
  checkout, sets `status: 503, times: 2` on an `http-out` channel with retries and passes on
  `--target aws` with the delivery recovering on the third attempt; a second sets a final `400`
  with no `times` and passes with the artifact in `error` and no further attempts (REQ-CH-009,
  CR-065 section 2).
- [ ] AC2 After each scenario of AC1, pass or fail, the twin has no behaviour left on the path
  (read through the twin's control API); `slow`, `down`, `cut`, `mdn` faults and `clock` and
  `housekeeping` steps still fail on `aws` with `not available on target aws`.
- [ ] AC3 `retry`, `reprocess` and `resend` steps (and the others of Q-882) pass on `--target aws`
  against the stand-in API running with persisted documents only (production mode), with each
  document sent by id; a unit test fails if any document the `aws` target can send is missing from
  `persisted-documents.json` (REQ-API-006, REQ-API-009).
- [ ] AC4 `expect.runs` with `match.trigger` and `match.route` and `status` passes and fails on
  `aws` as on `local` for the same fixture (REQ-API-011).
- [ ] AC5 API test: `channel` and `channels` return `consecutiveFailures` (0 with no health entry)
  and `lastErrorCode` (null with none) from the channel's health entry, for the caller's tenant only
  (REQ-CH-011, REQ-SEC-001); the schema diff is exactly the two fields. Runner integration test:
  `expect.channels` with `failures`, `lastSuccess` and `errorCode` passes and fails on `aws` as on
  `local` for the same fixture, including a refused login on a pull channel (`CHANNEL_AUTH`).
- [ ] AC6 `expect.archives` passes on `aws` against the stand-in's bucket (local S3 server passed as
  the client factory in the test); a key outside the scenario tenant's archive prefix is refused by
  the store (REQ-SEC-001, REQ-CH-012).
- [ ] AC7 An `s3` fixture scenario bound with `{twin.bucket}`, `{twin.region}` and a
  `{scenario}`-prefixed key prefix passes on `aws` (stand-in, local S3 server) and on `local`; a
  binding whose prefix lacks the scenario token fails setup naming the channel.
- [ ] AC8 Holdout hygiene: reports name scenario, step, channel, codes and states only; no key,
  bucket key, id or object content appears in the printed or JSON report; the runner still refuses
  a scenario path inside its checkout (section 17).
- [ ] AC9 No CI job runs the `aws` target against AWS; the local target's tests pass unchanged
  (Q-690).

## Test plan
- Unit: fault target rules, action documents in the manifest, runs paging and mapping, archive
  prefix guard, s3 prefix guard, capability reasons; fake fetch and fake S3 client.
- Integration: extend `test/aws-target.int.test.ts` (stand-in API in production mode with the
  runner manifest, compose partner simulator and S3 server) with AC1, AC3, AC4, AC6, AC7.

## Out of scope
- The `as2` twin on `aws` (WP-608h). Any GraphQL change beyond the two `Channel` fields of
  CR-065 decision point 2; showing them in the console.
- Provisioning the twin bucket or the partner simulator on staging (Q-884, human step).
- Editing `specs/holdout-format.md`. Reading holdout scenarios.

## Size
About 1,100 to 1,400 changed lines with tests, plus the regenerated manifest, SDL and API report.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
