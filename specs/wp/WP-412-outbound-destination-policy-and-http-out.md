# WP-412: Outbound destination policy, and `http-out` under it (CR-038)
Phase: P4 · Packages: packages/channels (new `destination/` module, `http-out/`, `http-channels.ts`, `index.ts` exports), specs/sections/11-channels.md, specs/sections/15-security-tenancy-and-access.md · Depends on: WP-401, WP-405, WP-410
Requirements: REQ-SEC-012 (new), REQ-SEC-004, REQ-CH-005, REQ-CH-009, REQ-CH-013 (new); CR-038 (approved 2026-12-24) sections 1 to 4 and its Decision; review finding R-01 (part) and R-09

## Goal
The spec states the outbound destination rule, and one function in `packages/channels` applies it. Given an IP address the connection is about to use and a policy, it allows or refuses. `http-out` is the first adapter to use it: every delivery and token request is checked on the resolved address at connect time. Under runtime `aws`, `url` and `authUrl` must be `https`. The other host-based channel types follow in WP-413, and the API and worker wiring in WP-531. This package goes first because it carries the CR's spec text and the shared policy code.

## Inputs
- CR-038 "Proposed changes" 1 to 4, and the Decision. Open points 1 to 5 take the suggested answers: every RFC 6890 range that is not globally reachable, IPv4 and IPv6; one operator list of allowed networks per environment; plain `ftp` kept, with a console warning (WP-531); `CHANNEL_UNREACHABLE` at connect and `CONFIG_INVALID` at save, so no new error code; `http://` refused under `aws`, with no per-channel override.
- `packages/channels/src/http-out/settings.ts` (`httpUrl`, `httpOutAuthSchema`, `httpOutSettingsSchema`) and `adapter.ts` (`HttpOutDeps.dispatcher`, the delivery request, the token request, `test`).
- `packages/channels/src/errors.ts` (`ChannelFailure`, `toChannelError`, fixed messages).
- `packages/channels/src/http-channels.ts` (`registerHttpChannels`) and its three callers: `apps/api/src/channel-registry.ts`, `apps/worker/src/local/channels.ts` and the tests. This package changes only the function signatures and keeps those callers compiling with the policy off; WP-531 wires the real policy.

## Deliverables
1. **Spec text** (CR-038 sections 1 and 2, word for word):
   - Section 15 gains REQ-SEC-012 (outbound destinations).
   - Section 11 REQ-CH-005 gains the `testChannel` sentence; REQ-CH-009 gains "Under runtime `aws`, `url` and `authUrl` must be `https`. `http-out` does not follow redirects."; a new REQ-CH-013 (channel hosts).
2. **Destination policy** (`packages/channels/src/destination/`):
   - `DestinationPolicy`: `{ enforce: boolean; allowedNetworks: readonly string[] }`. CIDRs are parsed and validated with Zod. A bad entry is `CONFIG_INVALID` when the policy is built, never at connect.
   - `checkAddress(policy, address)`: refuses the special-purpose ranges of RFC 6890 that are not globally reachable, IPv4 and IPv6, including IPv4-mapped IPv6 addresses, unless an allowed network contains the address. The ranges are one table with a comment naming each RFC 6890 entry. Addresses are compared in their normalised binary form, so other spellings of the same address (leading zeros, `::ffff:` dotted form) are judged the same way.
   - A checked `lookup` for Node `net` and `tls` connections. It resolves every address of the name and refuses the connection when any address is refused, so a name with one public and one private address fails. It returns only checked addresses to the socket.
   - A refusal is a `ChannelFailure` with one fixed message, mapped by `toChannelError` to `CHANNEL_UNREACHABLE`. The code and message are the same for every refused address, so the answer does not tell internal hosts apart (REQ-CH-005 as amended). The log entry carries the reason code only, never the address or host name (REQ-CON-004, REQ-CON-008).
   - `literalAddressIssue(policy, host)`: for settings schemas. It refuses a literal IP address that the policy refuses, as a field error. Host names pass; the connect-time check is the control (CR-038 section 3).
3. **`http-out`**:
   - `createHttpOutAdapter` takes a required `destinations: DestinationPolicy` in `HttpOutDeps`. When no `dispatcher` is passed, the adapter builds an undici `Agent` whose `connect` uses the checked lookup. When a test passes its own dispatcher, the adapter still checks the resolved address through the dispatcher's connect hook, so a test dispatcher cannot skip the policy by accident.
   - The delivery request, the token request and `test` (`HEAD`, `OPTIONS`, `token`) all go through it.
   - Redirects are not followed: a 3xx is judged by `successCodes` like any other status (REQ-CH-009 as amended).
   - The settings schema depends on the policy. With `enforce` on, `url` and `authUrl` must use `https`. A literal IP address in either is checked with `literalAddressIssue`. The same refinement runs again at send and at test, so settings saved before the policy changed are refused at connect too.
4. **Registration**: `registerHttpChannels` takes the policy with the out-adapter deps, as a required field, so a registry without a policy does not type-check. The existing callers pass `{ enforce: false, allowedNetworks: [] }` and a `// WP-531` comment. The other register functions are changed in WP-413.

## Acceptance criteria
Each security case is a test written first: it fails on main and passes after the change.
- [ ] AC1 Section 15 shows REQ-SEC-012, and section 11 shows the REQ-CH-005 and REQ-CH-009 additions and REQ-CH-013, as CR-038 words them.
- [ ] AC2 `checkAddress` with `enforce: true` refuses an address from every entry of the RFC 6890 IPv4 and IPv6 special-purpose tables (sections 2.2.2 and 2.2.3) whose "Global" flag is not True, plus loopback, multicast (`224.0.0.0/4`, `ff00::/8`) and the unspecified addresses, which REQ-SEC-012 names. The test table holds one address per entry, at least: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `240.0.0.0/4`, `255.255.255.255/32`, `::/128`, `::1/128`, `::ffff:0:0/96` (every IPv4-mapped address), `100::/64`, `2001::/23`, `2001:db8::/32`, `fc00::/7` and `fe80::/10`. It allows a public IPv4 and a public IPv6 address. With `enforce: false` every case is allowed (REQ-SEC-012, CR-038 section 4 and open point 1).
- [ ] AC3 An address inside an operator allowed network passes with `enforce: true`. A malformed allowed network is `CONFIG_INVALID` when the policy is built (CR-038 open point 2).
- [ ] AC4 With a fake resolver, a host name that resolves only to a private address, and one that resolves to one public and one private address, are both refused at connect with `CHANNEL_UNREACHABLE`. No socket is opened (REQ-SEC-012, DNS rebinding).
- [ ] AC5 `http-out` with `enforce: true`: a send, a token request and each `testProbe` to `127.0.0.1`, to `169.254.169.254` and to a name resolving to `10.0.0.5` give the same error code and the same message. A test HTTP server on loopback records no request (REQ-CH-005 as amended, REQ-SEC-012).
- [ ] AC6 `http-out` does not follow a redirect: a 302 whose `Location` is a loopback URL is not fetched, and the send fails with `CHANNEL_REJECTED` unless 302 is in `successCodes` (REQ-CH-009 as amended).
- [ ] AC7 With `enforce: true`, saving `http-out` settings with an `http://` `url` or `authUrl` fails with a field error on that path. A literal private IP address in `url` fails with a field error. A send with stored `http://` settings fails with `CONFIG_INVALID` and opens no connection (REQ-CH-009 as amended, REQ-SEC-004, CR-038 open point 5).
- [ ] AC8 With `enforce: false`, every existing `http-out` test passes unchanged, including the partner-simulator twin tests on `http://localhost` (CR-038 "Compatibility").
- [ ] AC9 No log line or error detail written by a refusal contains the host name, the address or the URL (REQ-CON-004, REQ-CON-008).
- [ ] AC10 `registerHttpChannels` without a destination policy fails type-checking (type test).

## Test plan
- Unit tests for the range table, `checkAddress`, the checked lookup with an injected resolver, and the settings refinement.
- `http-out` tests against a local HTTP server, with the policy on and off.
- Test names carry the ids, for example `CR-038 REQ-SEC-012 a name with one private address is refused at connect`.

## Out of scope
- `sftp`, `ftp`, `ftps`, `smtp`, `imap` and `pop3` (WP-413).
- Reading the policy from the environment, the API's `testChannel` wiring, the worker wiring and the console warning for plain `ftp` (WP-531).
- The other `http-out` items of finding R-12 (WP-405d).
- Network controls in the AWS account (CR-038 option 3): WP-601 and WP-602.
- Any frozen contract or new error code.

## Size
About 900 to 1,200 changed lines, most of them tests and the range table.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
