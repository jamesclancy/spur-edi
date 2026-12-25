# WP-414: Destination policy follow-ups: every checked address tried, explicit FTPS name check proven, refusals logged
Phase: P4 · Packages: packages/channels (`destination/`, `ftp/session.ts`, `sftp/`, `smtp/`, `imap/`, `pop3/`, `http-out/adapter.ts`, `test-connection.ts`, their tests), specs/questions/Q-530.md (heading tidy only) · Depends on: WP-412, WP-413
Requirements: REQ-SEC-012, REQ-SEC-004, REQ-CH-005, REQ-CH-006, REQ-CH-009, REQ-CON-004, REQ-CON-008; section 11 (destination policy), section 15; CR-038 sections 3 and 4 and its Decision; Q-530 (decided 2026-12-25); follow-ups of PRs #275 and #290

## Goal
Under an enforced destination policy a channel client connects only to the first checked address of a name, so a partner whose first address (often IPv6) is unreachable fails although its next address works. After this package the clients try each checked address in turn, within the channel's own timeout. The explicit FTPS certificate check against the configured name, not the address, is proven by a test. A refused `testChannel` probe and a refused token request are logged as structured lines that say what was refused, for which channel and why, with no address, host, URL, payload or secret.

## Inputs
- `packages/channels/src/destination/target.ts`: `connectTarget` returns one `ConnectTarget` (`host` = first checked address, `servername`); `tlsServername`. `lookup.ts`: `createCheckedLookup`, `onRefused(reason)` (not wired by any caller).
- CR-038: a name with one public and one private address is refused as a whole; the check runs on the address in use at connect time.
- `packages/channels/src/ftp/session.ts` (`servername` keeps SNI and the certificate check on the configured name, REQ-CH-006; `checkedPassiveTransfer`, `// SPEC-Q-530`).
- `packages/channels/src/test-connection.ts`: logs `channel.test` with `errorCode` only, so a policy refusal and an unreachable host log the same; the logger is optional.
- `packages/channels/src/http-out/adapter.ts`: `fetchToken` has no channel context, so a refused or failed token request in `send` and in `test` (probe `token`) is not logged with a channel id (PR #275 follow-up); the delivery path logs `http-out.destination-refused`.
- `specs/questions/Q-530.md` has `## Decision` twice, the first one empty.

## Deliverables
1. **Address list.** `connectTarget` (or a sibling) returns every checked address of the name in resolver order, after checking all of them (one refused address still refuses the name). The `sftp`, `ftp`, `ftps`, `smtp`, `imap` and `pop3` clients try the addresses in order and move to the next only on a connect-phase failure (refused, unreachable, connect timeout), never after authentication started. The total time stays within the channel's existing connect timeout. `http-out` gets the same through its checked connector where undici allows it; otherwise the PR says why not.
2. **FTPS name.** A test against a local explicit-FTPS server whose certificate names `partner.test` only: a channel configured with `host: partner.test`, resolved to `127.0.0.1` by the injected resolver, connects; a server whose certificate names only `127.0.0.1` is refused with `CHANNEL_AUTH` or the TLS failure code the adapter uses today. The same for implicit FTPS if the fixture allows it at no extra cost.
3. **Refusal logs.** One structured line per refusal, `channel.destination-refused`, with `channelId` (when known), `channelType`, `operation` (`test`, `token`, `send`, `poll`) and the refusal `reason` code from `DestinationRefusalReason`; `testChannel` and the `http-out` token path pass their channel context or a logger so the line can be written. A token request refused by the token endpoint (status) logs `http-out.token-refused` with `channelId` and `status` only.
4. **Q-530 tidy.** The empty first `## Decision` heading in `specs/questions/Q-530.md` is removed, leaving one.

## Acceptance criteria
- [ ] AC1 With an injected resolver that gives `::1` (no listener) then `127.0.0.1` (the twin), each of `sftp`, `ftp`, `ftps` (explicit and implicit), `smtp`, `imap` and `pop3` connects to the second address and completes its test probe; on main each fails `CHANNEL_UNREACHABLE` (REQ-SEC-012, REQ-CH-005).
- [ ] AC2 A name with one allowed and one refused address is still refused before any connection, and the listener sees none (CR-038, REQ-SEC-012).
- [ ] AC3 Authentication failure on the first address does not try the second: a wrong password ends `CHANNEL_AUTH` after one connection (REQ-CH-006).
- [ ] AC4 With every address unreachable, the probe ends within the channel's connect timeout plus a small margin (fake timers or a bound in the test) with `CHANNEL_UNREACHABLE`.
- [ ] AC5 Explicit FTPS checks the certificate against the configured name: the `partner.test` certificate passes when connecting to `127.0.0.1`, and a certificate for `127.0.0.1` only is refused (REQ-CH-006, REQ-SEC-004).
- [ ] AC6 A `testChannel` probe refused by the policy logs one `channel.destination-refused` line with `operation: test`, the channel id and type and the reason code; an `http-out` token request refused by the policy logs one with `operation: token` during `send` and during a `token` probe (REQ-CON-008, PR #275 follow-up).
- [ ] AC7 No log line or error detail from AC1 to AC6 contains an address, host name, URL, token, secret or body (REQ-CON-004, REQ-CON-008); the test scans the captured lines.
- [ ] AC8 `grep -c "^## Decision" specs/questions/Q-530.md` is 1.
- [ ] AC9 The existing channel, destination and `testChannel` tests pass unchanged (WP-413 minimum).

## Test plan
- Unit tests with the injected resolver and the local twins already used by WP-413 (AC1 to AC4), a TLS fixture with two certificates (AC5), captured logger lines (AC6, AC7).
- Test names carry the ids, for example `REQ-SEC-012 a client tries the next checked address after a refused connect`.

## Out of scope
- Reading the policy from configuration and the API and worker wiring (WP-531).
- Happy Eyeballs racing (parallel attempts); attempts here are sequential.
- The PASV rule itself (Q-530 decided; unchanged).

## Size
About 800 to 1,200 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
