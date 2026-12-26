# WP-716: Channel follow-ups: FTP behind NAT, refusal log lines, FTP error classes, passive port race in tests
Phase: P7 · Packages: packages/channels (`ftp/session.ts`, `http-out/adapter.ts`, `sftp/`, `s3/`, `as2/`, `destination/` logging helper, `test/ftp-global-setup.ts`) · Depends on: WP-413, WP-414, WP-404
Requirements: REQ-SEC-012, REQ-CH-005, REQ-CH-013, REQ-CON-008; Q-530; P7 backlog (`specs/backlog/P7.md`), entries of 2026-12-25: #290 review "an FTP server behind NAT that announces its private address in PASV fails (AC3 requires it; EPSV is tried first)"; #309 (WP-414) "refusal log lines for the poll and send paths of the other adapters"; #309 (WP-414) "retire the duplicate `http-out.destination-refused` line"; #309 run "an ftp-drop test returned INTERNAL instead of CHANNEL_UNREACHABLE on a cut before the listing"; main CI 601a441 "a holdout-runner test picks a free port and then asks Docker to bind it (port race)"

## Goal
FTP data connections always go to the control connection's address, so a private address announced in
PASV by a server behind NAT is ignored rather than refused, as WP-413 AC3 requires; the refusal stays
for the control address. Every adapter logs a destination refusal on its poll and send paths with the
shared `logDestinationRefused`, and `http-out` logs it once. A connection cut by the server before
the listing is classified `CHANNEL_UNREACHABLE`, not `INTERNAL`. The FTP integration setup no longer
picks free passive ports and then asks Docker to bind them.

## Inputs
- `packages/channels/src/ftp/session.ts:77-96,87,165-185`; `http-out/adapter.ts:224,392,398`; `test-connection.ts:71`; `test/ftp-global-setup.ts:39-58`; `test/ftp-drop.int.test.ts`; Q-530; WP-413 AC3.

## Deliverables
1. PASV: when the announced host differs from the control address, connect to the control address and log `ftp.pasv_address_ignored` (no address in the log beyond what REQ-CON-008 allows), without calling `assertAddressAllowed` on the announced host.
2. `logDestinationRefused` on the poll and send paths of `sftp`, `ftp`/`ftps`, `s3`, `as2`, `smtp`, `imap`, `pop3`; the extra `http-out.destination-refused` line removed.
3. `classify` maps the basic-ftp close and reset messages seen before a listing to `CHANNEL_UNREACHABLE`; a test reproduces the cut deterministically.
4. FTP test setup lets Docker assign the passive range or retries binding, so no port is chosen and then bound by another process.

## Acceptance criteria
- [ ] AC1 Against the FTP twin configured to announce a private address in PASV, with the destination policy on and the twin's control address allowed, a poll and a send succeed (WP-413 AC3, backlog #290).
- [ ] AC2 A control address that resolves to a private address is still refused with `CHANNEL_UNREACHABLE` (REQ-SEC-012).
- [ ] AC3 Each listed adapter emits one `destination-refused` log line with scope and path (`poll` or `send`) on a refused destination; `http-out` emits exactly one (backlog #309).
- [ ] AC4 A server that closes the connection before the listing gives `CHANNEL_UNREACHABLE` in a deterministic test (backlog #309 run).
- [ ] AC5 The FTP integration suite passes 20 runs in a row in the integration lane with no port bind error (backlog main CI 601a441).

## Test plan
Unit tests for classification and logging; FTP twin integration tests.

## Out of scope
Changing the destination policy rules. EPRT/PORT active mode.

## Size
About 400 to 700 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
