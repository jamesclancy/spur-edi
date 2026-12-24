# WP-314i: Holdout format 2: HTTP drop options and request checks
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314f, WP-314d
Requirements: CR-037 sections 7 (`drop` captures) and 8 (as approved); REQ-CH-008, REQ-CH-009, REQ-SEC-006; Q-052

> **Blocked until CR-037 is approved.** Build to CR-037 as approved.

## Goal
Scenarios can test `http-in` the way a partner meets it, refused logins, chosen headers, idempotent repeats and expected status codes included, and can check the method and headers of what `http-out` sent.

## Inputs
- CR-037 section 8 (`http.auth`, `http.headers`, `http.idempotencyKey`, `http.expectStatus`, `http.sameArtifactAs`; `expect.outbound[].http`) and section 7 (`capture` from a `drop`'s `artifactId`).
- WP-314d drivers (`http-in` drop, `http-out` captures with method and headers from WP-408b).
- WP-405 handler statuses: `202`, `401`, `409`, `413`, `415`.

## Deliverables
- `http-in` drop options: auth `secret`, `none` or `wrong` (a key or HMAC signature that cannot match); extra headers (authentication headers refused at load); `Idempotency-Key`; expected status (default `202`); `sameArtifactAs` comparing the answer's `artifactId` with an earlier drop step's.
- The drop step keeps the answer's status and `artifactId` for `capture` steps with `from.drop`.
- `expect.outbound[].http` on `http-out` channels: `method` and header name to glob, names case-insensitive.
- Gate entries switched on (WP-314f). Symptoms show statuses and header names only.

## Acceptance criteria
- [ ] AC1 A drop with `auth: none` and `expectStatus: 401` passes and creates no artifact; with `auth: wrong` and HMAC the same (REQ-CH-008, REQ-SEC-006).
- [ ] AC2 Two drops with the same `idempotencyKey` and body, the second with `sameArtifactAs` the first, pass and create one artifact; the same key with another body and `expectStatus: 409` passes (REQ-CH-008).
- [ ] AC3 A drop with `Content-Type` the channel does not allow and `expectStatus: 415` passes.
- [ ] AC4 An `http-out` channel with `method: PUT` and an extra header passes an `expect.outbound` entry naming both, and fails one naming `POST` (REQ-CH-009).
- [ ] AC5 A `capture` from a drop's `artifactId` is usable in a later `match` (for example on `expect.artifacts`).
- [ ] AC6 No report line holds a header value, key, signature or body.

## Test plan
- Unit tests with an in-process API stub and capture server; integration tests (integration tag) against the local API.

## Out of scope
- HTTP twin answer codes and delays (WP-408c, WP-314n).

## Size
About 500 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
