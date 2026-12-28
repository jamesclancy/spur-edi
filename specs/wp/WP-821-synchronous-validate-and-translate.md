# WP-821: Synchronous validate and translate endpoints
Phase: P8 · Packages: apps/api (REST routes in `node-adapter.ts` and a Lambda entry, wiring), packages/engine (a sync entry on the dry-run path, full outputs), packages/graphql (shared auth helper, if needed), infra/cdk (API Gateway routes) · Depends on: WP-801, WP-504c, WP-602b, WP-503
Requirements: REQ-API-015, REQ-API-010, REQ-API-014, REQ-SEC-001, REQ-SCR-003; section 15 role matrix (synchronous rows); Q-963; Q-291; P8 backlog entry 5

## Goal
`POST /sync/{tenant}/validate` and `POST /sync/{tenant}/translate` take a raw document and answer in the
response: validation issues, or translated outputs with placeholder numbers. They reuse the dry-run
engine path, create no artifact, keep no payload, and obey size, time and rate limits.

## Inputs
Q-963 as answered; `packages/engine/src/dry-run/index.ts` and `apps/api/src/sources/dry-run.ts`
(WP-504c); `POST /inbound/...` routing (`node-adapter.ts`, `inbound-lambda.ts`); the token verifier and
API key path; WP-801's limiter.

## Deliverables
1. Engine: a sync entry that takes bytes, a grammar (validate) or a route and optional inbound channel
   (translate), runs on scratch stores, and returns full outputs up to the response limit.
2. API: routes with auth (bearer token or API key), tenant slug checked against the principal, role
   checks, body limit 1 MiB, 10-second budget, JSON answers per Q-963.
3. Metrics `SyncCalls` and `SyncDurationMs` by endpoint and outcome; logs without payload.
4. CDK: two routes to the API function (or a dedicated function if the 10-second budget needs it),
   covered by the API's WAF.

## Acceptance criteria
- [ ] AC1 Validate with a valid D96A ORDERS answers 200 `ok: true` and no issues; with a broken one, 200
  `ok: false` and the same issues `parseSample` reports for it (REQ-API-015).
- [ ] AC2 Translate on the section 10 example route answers 200 with the JSON output equal to the dry
  run's for the same file, `placeholders: true`, and the tracking store, blob store, counters and state
  are unchanged afterwards.
- [ ] AC3 A 1 MiB + 1 byte body answers 413 without reading further; a mapping that loops answers within
  10 seconds with the mapping timeout issue (REQ-SCR-003).
- [ ] AC4 A key of tenant A on `/sync/<tenant B>/...` answers 404; a viewer may validate and gets 403 on
  translate (section 15).
- [ ] AC5 The 61st call in a minute answers 429 with `Retry-After` (REQ-API-014).
- [ ] AC6 No log line, metric or stored item contains the body or outputs.
- [ ] AC7 Unknown grammar or route answers 400 with a code; more than 10 outputs answers 422
  `TOO_MANY_OUTPUTS`.

## Test plan
Engine tests on the sample fixtures; API tests through the local server; CDK assertions.

## Out of scope
Tracked synchronous translations; GraphQL operations for this (Q-963).

## Frozen contracts
None.

## Size
About 1,100 to 1,400 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
