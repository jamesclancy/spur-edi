# WP-905: A guide for each channel type
Phase: P9 · Packages: docs/guide/channels (one page per type or family), tools/docs-site (tests that tie the pages to the registry and to the filename template code) · Depends on: WP-903, WP-401, WP-402, WP-403, WP-404, WP-405, WP-406, WP-407, WP-409, WP-410, WP-412, WP-413, WP-415, WP-531, WP-539, WP-707, WP-708, WP-716
Requirements: REQ-CH-001 to REQ-CH-013, REQ-SEC-006, REQ-SEC-012; section 11 channel types table; P9 backlog entry 1 ("each channel type")

## Goal
For every channel type, an integration developer finds when to use it, how its settings fit
together, which secrets an Admin sets, how to test the connection, which local twin stands in for it,
and the behaviour common to all channels. Settings tables are not repeated: each page links the
generated reference (WP-903) for field detail.

## Inputs
Section 11 and REQ-SEC-006, REQ-SEC-012; the generated reference anchors; the channel registry;
`packages/channels/src/filename.ts` (REQ-CH-001); the twins in `docker/compose.yaml` and
`tools/partner-simulator`.

## Deliverables
1. `docs/guide/channels/index.md`: inbound and outbound, push and pull, the common behaviour: polling
   and the "still being written" rule (REQ-CH-002), the duplicate window and policies (REQ-CH-003),
   write-only secrets and who sets them (REQ-CH-004), test connection and its refusals (REQ-CH-005,
   REQ-SEC-012), outbound filename templates with every token (REQ-CH-001), one poller per channel and
   limits (REQ-CH-007), channel-health alerts and last success (REQ-CH-011), archive copies
   (REQ-CH-012), allowed destinations and the egress IPs shown in the console (REQ-CH-013).
2. One page (or one section of a family page) per type in the section 11 table: `s3`, `localdir`,
   `sftp`, `sftp-server`, `ftp`, `ftps`, `http-in`, `http-out`, `smtp`, `imap`, `pop3`, `ses-in`, `as2`,
   `database`. Each covers direction and mode, typical setups, the secrets, type-specific behaviour
   (host key pinning, explicit and implicit TLS, `http-in` authentication and `Idempotency-Key` and the
   `202 Accepted` answer, `http-out` authentication, success codes and the https rule, AS2 profiles,
   agreements, connectors and MDNs, database reads and writes), the local twin and what differs under
   runtime `aws` (for example `localdir` is development only).
3. A test that every registered channel type has a guide section and a link to its reference anchors.
4. A test that renders each filename template example in the guide with the real template function
   and compares the result printed in the guide.

## Acceptance criteria
- [ ] AC1 Every type the channel registry returns has a guide section that links its reference anchors
  for each direction it supports (test against the registry; REQ-CH-004 secrets named per type).
- [ ] AC2 Every REQ-CH-001 token appears in the filename template table, and every example in the
  guide renders to the printed result through the real template code (test).
- [ ] AC3 The destination policy section states which ranges are refused, that the check is made at
  connect time, and that `local` runtime allows twins (REQ-SEC-012, REQ-CH-013); the reviewer checks it
  against `packages/channels/src/destination`.
- [ ] AC4 Examples use RFC 2606 host names and RFC 5737 or RFC 3849 documentation addresses only, and
  invented credentials that are visibly fake (test over the pages).
- [ ] AC5 Each type-specific claim cites a test or code path in the PR description; none contradicts
  the code.
- [ ] AC6 `pnpm docs:build` passes its link check.

## Test plan
Vitest in `tools/docs-site`: registry coverage, filename template examples, host and address scan.

## Out of scope
Settings tables (generated in WP-903); deployment of Transfer Family or SES (operator runbooks);
new channel behaviour.

## Frozen contracts
None.

## Size
About 1,000 to 1,400 changed lines, mostly Markdown.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
