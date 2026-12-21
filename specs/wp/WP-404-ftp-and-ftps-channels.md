# WP-404: `ftp` and `ftps` channels
Phase: P4 · Packages: packages/channels · Depends on: WP-401, WP-002
Requirements: REQ-CH-001, REQ-CH-002, REQ-CH-005, REQ-CH-006, REQ-ENG-006, REQ-SEC-004; section 11 row `ftp`, `ftps`

## Goal
The `ftp` and `ftps` channels poll and upload using `basic-ftp` (ADR-011), in passive mode. `ftps` supports explicit TLS (`AUTH TLS`) and implicit TLS, validates the server certificate, and can pin it. Both directions pass the WP-401 contract suites against the `pure-ftpd` twin.

## Inputs
- Section 11 (`ftp`, `ftps` row: "Explicit and implicit TLS, passive mode"; REQ-CH-001, 002, 005, 006); section 15 REQ-SEC-004 (TLS 1.2 or later on every connection).
- WP-401: adapter interfaces, `pollChannel`, secrets, error mapping, contract suites, common inbound settings.
- WP-002 compose file: the `ftp` service (`stilliard/pure-ftpd`, plain FTP and explicit FTPS with a dev-only self-signed certificate; `AUDIT_WRITE` capability, Q-017).
- ADR-011: `basic-ftp` is an approved dependency.

## Deliverables
- `packages/channels/src/ftp/settings.ts`: shared base (host, port, username, inbound path, outbound path, timeouts, `supportsRename` default true, common inbound settings). `ftp` adds nothing. `ftps` adds `tlsMode` (`explicit` or `implicit`, required), `minTlsVersion` (default and floor TLS 1.2), optional `caCertificate` (PEM, a public value), optional `certificateFingerprints` (SHA-256, for pinning). Secret field: `password`.
- Passive mode is always used; active mode is not offered (section 11 names passive mode only).
- `packages/channels/src/ftp/inbound.ts` and `outbound.ts`: list, filter, download stream, post-actions (delete, rename to `moveTo`, leave); upload to a temporary name then `RNFR`/`RNTO` to the final name; skip if the final name exists with the same size (`SIZE` or listing).
- Certificate validation: standard chain validation against system roots or `caCertificate`; with `certificateFingerprints`, the leaf fingerprint must also match. Any failure raises `CHANNEL_AUTH` (REQ-CH-006).
- `test`: connect, negotiate TLS for `ftps`, log in, list; latency and typed errors.
- Registration of `ftp` and `ftps` (in and out) in the channel registry.
- Integration tests with Testcontainers using the `pure-ftpd` image pinned in `docker/compose.yaml`. Implicit TLS runs the same image configured for implicit TLS in the test. If the pinned image cannot serve implicit TLS, the builder raises a question with the evidence instead of adding an image.

## Acceptance criteria
- [ ] AC1 `ftp` against the twin passes `describeInboundChannel` and `describeOutboundChannel` in passive mode (passive mode; section 17 integration bar).
- [ ] AC2 `ftps` with `tlsMode: explicit` against the twin passes both contract suites, and the control and data connections are TLS (explicit TLS).
- [ ] AC3 `ftps` with `tlsMode: implicit` connects, logs in, lists, downloads and uploads against a twin configured for implicit TLS (implicit TLS).
- [ ] AC4 With the twin's self-signed certificate not trusted and no pin, `test` fails with `CHANNEL_AUTH`; trusted through `caCertificate` it succeeds; with a wrong `certificateFingerprints` entry it fails with `CHANNEL_AUTH` (REQ-CH-006).
- [ ] AC5 A `minTlsVersion` below TLS 1.2 is rejected by the settings schema with `CONFIG_INVALID` (REQ-SEC-004).
- [ ] AC6 Inbound: a file still being written is skipped until stable; post-actions run only after the sink resolves; the remote file is untouched when the sink rejects (REQ-CH-002).
- [ ] AC7 Outbound: temporary name then rename; a repeat send with the final name present at the same size is skipped (REQ-CH-001, REQ-ENG-006).
- [ ] AC8 Wrong password gives `CHANNEL_AUTH`; closed port and timeout give `CHANNEL_UNREACHABLE`; a refused upload (permission denied on the target folder) gives `CHANNEL_REJECTED` (REQ-CH-005).

## Test plan
- Unit tests for settings and error mapping with a stubbed client.
- Integration tests (integration tag) against the `pure-ftpd` twin via Testcontainers in three modes: plain, explicit TLS, implicit TLS.
- Test names carry ids, for example `REQ-CH-006 ftps pinned fingerprint mismatch fails with CHANNEL_AUTH`.

## Out of scope
- Active-mode FTP; FTP servers we host; NAT egress (WP-601).
- Any other channel type.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
