# WP-413: Destination policy for `sftp`, `ftp`, `ftps` and mail channels (CR-038)
Phase: P4 · Packages: packages/channels (`sftp/`, `ftp/`, `smtp/`, `imap/`, `pop3/`, `mail/settings.ts`, the `register*` functions, `index.ts`) · Depends on: WP-412, WP-403, WP-404, WP-406, WP-406b
Requirements: REQ-SEC-012, REQ-CH-013, REQ-CH-005, REQ-CH-006; CR-038 sections 3 and 4 and its Decision; review finding R-01 (part)

## Goal
Every channel type that takes a free `host` and `port` connects only to addresses the destination policy of WP-412 allows. The check runs on the resolved address at connect time, for every connection the channel opens: control and data connections, polls, sends and connection tests. A literal private IP address is refused when the settings are saved. After this package, no outbound connection in `packages/channels` can skip the policy.

## Inputs
- WP-412: `DestinationPolicy`, `checkAddress`, the checked lookup, `literalAddressIssue`, the fixed refusal mapped to `CHANNEL_UNREACHABLE`.
- `packages/channels/src/sftp/client.ts` (connect config, `host`), `ftp/session.ts` (`connect`, `connectImplicitTLS`, passive mode by EPSV, then PASV to the control host), `smtp/adapter.ts` (nodemailer transport `host`), `imap/client.ts` (imapflow `host`), `pop3/client.ts` (`netConnect`, `tlsConnect`), `mail/settings.ts` (`host`, TLS options).
- The settings schemas with `host`: `sftp/settings.ts`, `ftp/settings.ts`, `mail/settings.ts`.
- The register functions: `registerSftpChannel`, `registerFtpChannels`, `registerMailChannels`, `createSmtpOutboundAdapter`, `createImapInboundAdapter`, `createPop3InboundAdapter`, and their callers in `apps/api/src/channel-registry.ts`, `apps/worker/src/local/channels.ts` and tests.

## Deliverables
1. **Connect-time check per client.** Each client resolves its host through the checked lookup, or connects a socket that the policy has checked, and hands that socket or address to the protocol library. How depends on the library: a `sock` or pre-connected socket for ssh2, a checked `lookup` or socket for basic-ftp, nodemailer and imapflow, and the checked lookup for the POP3 client's own `net` and `tls` calls. TLS keeps validating the certificate against the configured host name (REQ-CH-006, REQ-SEC-004); only the address is checked, the name used for SNI and verification does not change.
2. **FTP data connections.** The passive data connection is checked like the control connection. A PASV or EPSV answer that names another address than the checked control address is refused unless that address also passes the policy (CR-038 section 1, "FTP data connections").
3. **Save-time check.** Each schema with `host` refuses a literal IP address that the policy refuses, as a field error on `host` (CR-038 section 3). The schemas are built from the policy, as WP-412 does for `http-out`.
4. **Registration.** Every register and create function above takes the `DestinationPolicy` as a required argument. The callers pass the policy-off value with the `// WP-531` comment that WP-412 started.
5. **One table-driven test over every host-based adapter**, in the style of `packages/channels/test/stop.test.ts` for the stop signal (WP-410): each adapter refuses a loopback destination with the policy on. The table is built from every registered type whose settings schema has a `host` field, so a new host-based adapter cannot be left out.

## Acceptance criteria
Each security case is a test written first: it fails on main and passes after the change.
- [ ] AC1 With the policy on, a poll, a send and `test` of `sftp`, `ftp`, `ftps` (explicit and implicit TLS), `smtp`, `imap` and `pop3` to `127.0.0.1`, to `169.254.169.254` and to a name that resolves to a private address each fail with `CHANNEL_UNREACHABLE` and the same fixed message. A listening test server on loopback sees no connection (REQ-SEC-012, REQ-CH-005 as amended).
- [ ] AC2 A name with one public and one private address is refused, for each client (REQ-SEC-012).
- [ ] AC3 With the policy on and the control address allowed through an allowed network, an FTP server whose passive answer names a refused address gets no data connection, and the transfer fails with `CHANNEL_UNREACHABLE` (CR-038 section 1). Superseded by WP-716 AC1 (Q-914): the announced host is ignored and the data connection goes to the checked control address.
- [ ] AC4 With the policy on, saving `sftp`, `ftp`, `ftps`, `smtp`, `imap` or `pop3` settings whose `host` is a literal private, loopback or link-local IPv4 or IPv6 address fails with a field error on `host`. A host name saves (REQ-CH-013, CR-038 section 3).
- [ ] AC5 With the policy off, every existing adapter test and the twin integration tests (atmoz/sftp, pure-ftpd, Mailpit, GreenMail over TLS) pass unchanged (CR-038 "Compatibility").
- [ ] AC6 SFTP host key pinning and FTPS and mail certificate checks still apply when the policy is on: a wrong pinned key still fails with `CHANNEL_AUTH` (REQ-CH-006).
- [ ] AC7 Calling any of the register or create functions without a policy fails type-checking (type test).
- [ ] AC8 No log line or error detail written by a refusal contains the host name or address (REQ-CON-008).

## Test plan
- Unit tests per client with an injected resolver and a loopback listener that counts connections.
- An FTP test server stub whose PASV answer names another address, for AC3.
- The existing integration suites against the compose twins with the policy off, for AC5 and AC6.

## Out of scope
- `http-out` (WP-412) and its R-12 items (WP-405d).
- `s3`, `as2`, `ses-in`, `localdir`, `http-in` and `sftp-server`: they take no partner host. The `s3` endpoint override stays refused outside local runs, as it is today.
- Reading the policy from the environment, and the API and worker wiring (WP-531).
- Refusing plain `ftp` under `aws`: CR-038 open point 3 keeps it. The console warning is WP-531.

## Size
About 900 to 1,300 changed lines, most of them tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
