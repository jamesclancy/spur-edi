# WP-913: Event webhooks and the synchronous validate and translate API
Phase: P9 · Packages: docs/guide/integrate (webhooks.md, sync-api.md, verifier example), tools/docs-site (tests that run the guide's verifier against the real signer and check the examples against the schemas) · Depends on: WP-901, WP-903, WP-801, WP-811, WP-812, WP-813, WP-814, WP-821, WP-838
Requirements: REQ-API-014, REQ-API-015, REQ-API-016, REQ-SEC-012, REQ-SEC-017; Q-961, Q-962, Q-963; Q-1124 (decision: add)

## Goal
From the guide alone, an integration developer on the tenant's side can receive Spur's event webhooks,
verify them correctly, and call the synchronous validate and translate endpoints. A test runs the
guide's verifier example against Spur's real signing code. A reader who copies it therefore gets a
verifier that accepts genuine deliveries, also during a secret rotation, and rejects changed bodies
and old timestamps.

## Inputs
REQ-API-015, REQ-API-016 and REQ-SEC-017; the webhook event schema (`packages/domain/src/webhook-event.ts`);
the signing and delivery code (WP-813) and its reference verifier test; the Webhooks screen (WP-814);
the synchronous endpoints and their limits (WP-821); rate limits (WP-801).

## Deliverables
1. `docs/guide/integrate/webhooks.md`:
   - setting up a subscription: creating it and its filters, and the signing secret, shown once;
   - the event types and their fields: metadata only, never payload content;
   - the request: an HTTPS POST with its headers, the signed timestamp and body, and both signatures
     during a 24-hour rotation;
   - verifying a delivery and rejecting replays older than 5 minutes;
   - what the receiver must answer, and within 5 seconds;
   - retries for 24 hours, and the 7-day delivery log;
   - the destination rules: public addresses only, no redirects (REQ-SEC-012, REQ-SEC-017);
   - sending a test event.
2. A verifier example in TypeScript that uses only Node's built-in `crypto`. The page shows it from
   its file.
3. `docs/guide/integrate/sync-api.md`:
   - `POST /sync/{tenant}/validate` and `/translate`, and how to authenticate;
   - the request and answer shapes;
   - the size, time and rate limits, and the roles allowed (section 15);
   - that nothing is tracked or stored (REQ-API-015);
   - the errors, including `RATE_LIMITED` (REQ-API-014).
4. Tests:
   - the verifier example accepts a delivery signed by the real signer, also with two signatures
     during a rotation;
   - it rejects a changed body, a wrong secret and an old timestamp;
   - the event example on the page parses with the event schema;
   - the sync request and answer examples parse with the endpoints' schemas.

## Acceptance criteria
- [ ] AC1 The guide's verifier accepts real signatures, both rotation signatures included. It rejects
  a changed body, a wrong secret and a timestamp older than 5 minutes (test against the real signer;
  REQ-SEC-017).
- [ ] AC2 The event example parses with the webhook event schema and holds no payload field (test;
  REQ-API-016).
- [ ] AC3 The sync examples parse with the endpoints' schemas, and the limits the page states equal the
  code's constants (test; REQ-API-015).
- [ ] AC4 Examples use `example.com` receivers, and secrets and keys that are visibly fake.
- [ ] AC5 `pnpm docs:build` passes its link check.

## Test plan
Vitest in `tools/docs-site`; docs link check.

## Out of scope
Changes to webhook delivery or the sync endpoints; client libraries in other languages.

## Frozen contracts
None.

## Size
About 700 to 1,000 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
