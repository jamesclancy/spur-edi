# WP-403: `sftp` channel with host key pinning
Phase: P4 · Packages: packages/channels · Depends on: WP-401, WP-002
Requirements: REQ-CH-001, REQ-CH-002, REQ-CH-005, REQ-CH-006, REQ-ENG-006, REQ-SEC-004; section 11 row `sftp`

## Goal
The `sftp` channel polls a partner SFTP server and uploads to it, using `ssh2-sftp-client` (ADR-011). The server host key is pinned in the channel settings, and an unknown or changed key fails the connection with `CHANNEL_AUTH` before any credentials are sent. Inbound polling follows REQ-CH-002 through the WP-401 poll loop. Both directions pass the WP-401 contract suites against the `atmoz/sftp` twin.

## Inputs
- Section 11 (`sftp` row, REQ-CH-001, 002, 005, 006); section 15 REQ-SEC-004 (TLS or SSH on every connection).
- WP-401: adapter interfaces, `pollChannel`, secrets resolution, error mapping, contract suites, common inbound settings.
- WP-002 compose file: the `sftp` service (`atmoz/sftp` pinned by digest, Q-017) and its user, port and upload folder.
- ADR-011: `ssh2-sftp-client` is an approved dependency (license gate applies to it and to `ssh2`).
- Q-049 (poll memory), Q-051 (receive sink).

## Deliverables
- `packages/channels/src/sftp/settings.ts`: host, port (default 22), username, remote inbound path, remote outbound path, `hostKeys` (one or more pinned host key fingerprints, SHA-256 base64 as OpenSSH prints them, required), connect and operation timeouts, `supportsRename` default true, common inbound settings. Secret fields: `password`, or `privateKey` with optional `passphrase`; one of the two is required.
- `packages/channels/src/sftp/inbound.ts`: `poll` lists the inbound path (non-recursive), yields `IncomingFile` with size and modified time and a lazy `open()` stream; `afterStore` deletes, moves to `moveTo`, or leaves (remembered by WP-401).
- `packages/channels/src/sftp/outbound.ts`: uploads to a temporary name in the target folder, then renames to the rendered final name; if the final name already exists with the same size, skips and returns a receipt marked as already present (REQ-ENG-006).
- `packages/channels/src/sftp/host-key.ts`: host key verification via the client's host verifier hook; compares the server key's SHA-256 fingerprint with the pinned list in constant time; mismatch raises `CHANNEL_AUTH` with the offered fingerprint in `details` (a public value) and no secret.
- `test`: connect, verify host key, authenticate, list the inbound or outbound folder; returns latency and typed errors (REQ-CH-005).
- Connection reuse within one poll or one send; every connection closed in `finally`.
- Registration of `sftp` (in and out) in the channel registry.
- Integration tests with Testcontainers using the image pinned in `docker/compose.yaml`; the test reads the twin's host key fingerprint at start-up and pins it.

## Acceptance criteria
- [ ] AC1 With the twin's fingerprint pinned, `test` returns `ok: true`; with a different fingerprint pinned, `test` and `poll` fail with `CHANNEL_AUTH`, and a test shows no authentication attempt reached the server (REQ-CH-006).
- [ ] AC2 Settings without `hostKeys` are rejected with `CONFIG_INVALID` (REQ-CH-006).
- [ ] AC3 Against the twin: list, filter by glob and by regex, skip a file still being written (size changes between two polls), download byte-exact, store through the sink, then run each post-action (delete, move, leave and remember); the remote file is untouched when the sink rejects (REQ-CH-002).
- [ ] AC4 Outbound against the twin: upload to a temporary name then rename to the final name; a repeat send of the same file is skipped when the final name exists with the same size (REQ-CH-001, REQ-ENG-006).
- [ ] AC5 Wrong password and wrong private key give `CHANNEL_AUTH`; a closed port gives `CHANNEL_UNREACHABLE`; an operation timeout gives `CHANNEL_UNREACHABLE` (REQ-CH-005).
- [ ] AC6 `sftp` inbound and outbound pass `describeInboundChannel` and `describeOutboundChannel` against the twin (section 17 integration bar: "all channel adapters against twins").
- [ ] AC7 Captured logs and errors from the AC5 runs contain no secret value and no payload bytes (REQ-CH-004, REQ-CON-008).

## Test plan
- Unit tests for settings, fingerprint comparison and error mapping with a stubbed client.
- Integration tests (integration tag) against the `atmoz/sftp` twin via Testcontainers, password and key authentication.
- Test names carry ids, for example `REQ-CH-006 unknown host key fails with CHANNEL_AUTH`.

## Out of scope
- `sftp-server` (Transfer Family SFTP server, partner pushes to us): it lands files in the inbox prefix and is received through the `s3` event path (WP-402) plus CDK (WP-602).
- Slow and flaky SFTP behaviour for the Chaos Partner (WP-408).
- NAT egress and fixed IPs (WP-601).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
