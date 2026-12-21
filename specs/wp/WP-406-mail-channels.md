# WP-406: `smtp`, `imap`, `pop3` and `ses-in` channels
Phase: P4 · Packages: packages/channels · Depends on: WP-401, WP-002, WP-402
Requirements: REQ-CH-001, REQ-CH-002, REQ-CH-004, REQ-CH-005, REQ-SEC-004, REQ-CON-003, REQ-CON-008; section 11 rows `smtp`, `imap`, `pop3`, `ses-in`

## Goal
Payloads travel by email in both directions. `smtp` sends an outbound file as an attachment through an SMTP relay with nodemailer. `imap` and `pop3` read attachments from a mailbox, and `ses-in` reads attachments from raw messages that SES stored in the tenant inbox prefix. Every attachment of a message becomes one `IncomingFile`. All four pass the WP-401 contract suites against their twins: Mailpit for `smtp`, GreenMail for `imap` and `pop3`, and GreenMail plus a folder for `ses-in`.

## Inputs
- Section 11 (`smtp`, `imap`, `pop3`, `ses-in` rows: "Payload as attachment", "Read attachments from a mailbox", "Mail to a tenant address"; REQ-CH-001, 002, 005); section 7 object layout (inbox prefix); section 15 REQ-SEC-004.
- WP-401: adapter interfaces, `pollChannel`, `ChannelStateStore` (remembered messages), secrets, error mapping, contract suites.
- WP-402: the `S3ChannelClient` interface and folder listing, reused by `ses-in`.
- WP-002 compose file: `mailpit` (SMTP 1025, UI and API 8025) and `greenmail` (IMAP 3143, POP3 3110) with pinned images.
- ADR-011: `nodemailer` and `imapflow` are approved dependencies; `mailparser` (MIT) is allowed in `packages/channels` by the P4 table (Q-050), subject to the section 17 license gate.
- Q-050 (answered): `mailparser` decodes messages and attachments, with no in-house MIME decoder; POP3 uses an in-house minimal client from RFC 1939, since no POP3 package is approved.
- Q-049 (remembered messages for "leave"), Q-051 (sink).

## Deliverables
- `packages/channels/src/mail/mime.ts`: a thin wrapper over `mailparser` (Q-050) that turns a raw RFC 5322 message into attachments (filename, content type, bytes). A part counts as an attachment when it has `Content-Disposition: attachment` or a filename. The wrapper enforces a maximum message size (default the 50 MB file cap) before parsing, and a parse failure or oversize message fails with `CHANNEL_REJECTED` for that message. No in-house MIME decoding.
- `packages/channels/src/smtp/`: settings (host, port, `security`: `starttls` required or `tls`, `from`, `to`, optional `cc`, subject template using the WP-401 placeholders, body text), secret fields `username` and `password` (optional for relays without auth). `send` attaches the file under its rendered filename with its content type. Mapping: authentication failure gives `CHANNEL_AUTH`; connection failure and timeout give `CHANNEL_UNREACHABLE`; a permanent `5xx` reply to the recipient or data gives `CHANNEL_REJECTED`; a transient `4xx` reply gives `CHANNEL_UNREACHABLE`. `test` connects, negotiates TLS and authenticates without sending.
- `packages/channels/src/imap/`: settings (host, port, TLS mode, mailbox, optional search filter on sender and subject, post-action `delete`, `move` to a mailbox, or `markSeen`), secret fields `username` and `password`. `poll` searches unseen or not-yet-remembered messages, downloads each, decodes attachments with `mime.ts`, and yields one `IncomingFile` per attachment with `remoteId` of mailbox, UIDVALIDITY, UID and part index. The post-action applies to the message after every attachment of it is stored.
- `packages/channels/src/pop3/client.ts`: in-house POP3 client over `node:tls` (implicit TLS) and `node:net` with `STLS`, supporting `USER`/`PASS`, `STAT`, `UIDL`, `LIST`, `RETR`, `DELE` and `QUIT`, with timeouts (Q-050).
- `packages/channels/src/pop3/`: settings (host, port, TLS mode, post-action `delete` or `leave`), secret fields `username` and `password`. `poll` lists by `UIDL`, retrieves new messages, decodes attachments; `delete` issues `DELE` then `QUIT` only after every attachment is stored; `leave` remembers the UIDL.
- `packages/channels/src/ses-in/`: settings (inbox prefix or local folder for the twin, optional allowed senders). Inbound reads raw messages that SES stored (via the `s3` channel client from WP-402 in AWS, or a folder locally, matching the section 11 twin "GreenMail plus folder"), decodes attachments, and yields one file per attachment; post-action deletes or leaves the raw message object.
- Messages without attachments are skipped, remembered, and counted in the poll summary; their content is not logged.
- Registration of `smtp` (out), `imap`, `pop3`, `ses-in` (in) in the channel registry.

## Acceptance criteria
- [ ] AC1 `smtp` against Mailpit: a sent file arrives as one attachment with the rendered filename, the configured recipients and subject, and byte-exact content, read back through the Mailpit API ("attachments out").
- [ ] AC2 `imap` against GreenMail: a message with two attachments yields two files with byte-exact content; each post-action (delete, move, mark seen) applies only after both are stored; when the sink rejects, the message is unchanged ("attachments in", REQ-CH-002).
- [ ] AC3 `pop3` against GreenMail: a message with one attachment yields one file; `delete` removes it only after store; `leave` does not fetch it again on the next poll (REQ-CH-002).
- [ ] AC4 `ses-in` with the folder twin: a raw message file with an attachment yields that attachment; a message from a sender outside the allowed list is skipped.
- [ ] AC5 `mime.ts` over `mailparser`: table-driven fixtures written for this repo cover nested multipart, base64, quoted-printable, RFC 2047 and RFC 2231 filenames, inline parts with filenames, a message with no attachments, and a message over the size limit (`CHANNEL_REJECTED`) (REQ-CON-003).
- [ ] AC6 Wrong credentials give `CHANNEL_AUTH` for `smtp`, `imap` and `pop3`; a closed port gives `CHANNEL_UNREACHABLE`; `smtp` with `security: starttls` against a server that does not offer STARTTLS fails rather than sending in clear text (REQ-CH-005, REQ-SEC-004).
- [ ] AC7 `smtp` passes `describeOutboundChannel` (rename checks skipped) and `imap`, `pop3` and `ses-in` pass `describeInboundChannel` against their twins (section 17 integration bar).
- [ ] AC8 Captured logs and errors from AC2, AC3 and AC6 contain no secret value, no message body and no attachment bytes (REQ-CH-004, REQ-CON-008).

## Test plan
- Unit tests for `mime.ts` (fixtures authored in this repo from the RFCs) and the POP3 client against a scripted in-process server.
- Integration tests (integration tag) against Mailpit and GreenMail via Testcontainers using the compose image tags, and a temporary folder for `ses-in`.
- Test names carry ids, for example `REQ-CH-002 imap message untouched when store fails`.

## Out of scope
- SES receipt rules, the tenant mail domain and the S3 inbox wiring in AWS (WP-602); SES as an outbound transport (the `smtp` type uses an SMTP relay, which SES also offers).
- The `Mailer` port and its adapters (platform notifications, not channels).
- Mail-based acknowledgements and MDN-like receipts.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
