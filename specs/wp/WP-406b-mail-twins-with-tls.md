# WP-406b: Mail twins with TLS in the compose stack
Phase: P4 · Packages: docker/compose.yaml (`mailpit` and `greenmail` services only), docker/mail-tls/ (new, dev-only certificate, key and keystore), docker/README.md, tools/stack-health (rules and tests for the changed ports only) · Depends on: WP-406, WP-002
Requirements: REQ-SEC-004, REQ-CH-005; section 11 rows `smtp`, `imap`, `pop3` (local twins Mailpit and GreenMail); section 5 pinned images; section 17 "Digital twins", holdout set B (G4)

## Goal
The local mail twins speak TLS, so the `smtp`, `imap` and `pop3` channels, which have no clear-text mode (REQ-SEC-004, WP-406), can reach them on `pnpm dev`. Today Mailpit accepts plain SMTP on 1025 and GreenMail serves plain IMAP on 3143 and POP3 on 3110, so every mail channel configured against the compose stack fails its TLS handshake, and set B's mail scenarios cannot run. The WP-406 integration tests already prove the configuration with a per-run certificate (`packages/channels/test/mail.int.test.ts`: `MP_SMTP_TLS_CERT`, `MP_SMTP_TLS_KEY`, `MP_SMTP_REQUIRE_STARTTLS`, `greenmail.tls.keystore.file`); this package gives the compose stack the same, with a committed dev-only certificate, as the SFTP twin has committed dev-only host keys.

## Inputs
- `docker/compose.yaml` `mailpit` (`axllent/mailpit`, pinned) and `greenmail` (`greenmail/standalone`, pinned) services.
- `packages/channels/test/mail.int.test.ts` and `test/tls-cert.ts`: the working TLS settings for both images.
- `docker/sftp/dev-only-host-keys/` and its README note: the precedent for committed dev-only key material.
- `tools/stack-health`: health checks and port rules.

## Deliverables
- `docker/mail-tls/`: a dev-only self-signed CA certificate, a server certificate and key signed by it for `localhost`, `127.0.0.1`, `mailpit` and `greenmail`, and a PKCS#12 keystore of the server pair for GreenMail, with a README saying they are for the local twins only and how they were generated (a script with `openssl` from the README, not a new dependency). Validity long enough for the project (for example 10 years).
- `mailpit`: STARTTLS required on its SMTP port with the dev-only pair. The host port variable stays `SPUR_MAILPIT_SMTP_PORT`.
- `greenmail`: IMAPS and POP3S (implicit TLS) with the dev-only keystore, on host ports `SPUR_GREENMAIL_IMAPS_PORT` (default 3993) and `SPUR_GREENMAIL_POP3S_PORT` (default 3995). The plain IMAP and POP3 ports are no longer published on the host (they may stay inside the container for its health check), so nothing configured against the stack can use clear text.
- `docker/README.md`: ports, the CA file to paste as a channel's `caCertificate`, and channel settings examples for `smtp` (`security: starttls`), `imap` and `pop3` (`security: tls`).
- `tools/stack-health` rules and its health checks updated for the new ports; health checks still pass in under two minutes.

## Acceptance criteria
- [ ] AC1 `docker compose up` brings `mailpit` and `greenmail` healthy, and `pnpm stack:health` passes with both images still pinned (section 5).
- [ ] AC2 An `smtp` channel with `security: starttls` and the dev-only CA as `caCertificate`, against the compose Mailpit, passes `testChannel` and sends a file that Mailpit's API shows as one attachment (REQ-SEC-004, REQ-CH-005).
- [ ] AC3 `imap` and `pop3` channels with `security: tls` and the dev-only CA, against the compose GreenMail, pass `testChannel` and receive an attachment from a message put into the mailbox (REQ-CH-005).
- [ ] AC4 A plain SMTP session to Mailpit that sends `MAIL FROM` without STARTTLS is refused, and no plain IMAP or POP3 port is published (REQ-SEC-004).
- [ ] AC5 The certificate files carry "dev-only" in their path and the README, and the repository's secret scanning configuration (if any) allows exactly these paths.

## Test plan
- `tools/stack-health` unit tests for the port rules.
- An integration test (integration tag) that runs AC2 and AC3 against the compose services, reusing the WP-406 helpers.

## Out of scope
- Channel adapter code (WP-406 is done; no change to `packages/channels/src`).
- The holdout runner's mail twin (WP-314e).

## Size
About 300 lines, not counting the generated certificate files.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
