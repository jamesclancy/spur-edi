# WP-314e: Holdout runner twin drivers, part 4: `smtp`, `imap` and `pop3`
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314b, WP-406b, WP-310b
Requirements: section 17 "Digital twins", holdout set B (G4); `specs/holdout-format.md` "Twin channels" (`smtp`, `imap` and `pop3`: mailpit and greenmail); section 11 rows `smtp`, `imap`, `pop3`; REQ-SEC-004

## Goal
The holdout runner's local target reads files an `smtp` channel sent from Mailpit, and drops files into `imap` and `pop3` channels by putting a message with the file attached into the GreenMail mailbox, over TLS (WP-406b).

## Inputs
- WP-314b `TwinDriver` interface and local target.
- Channel settings: `smtp` (`to`, `cc`, `host`, `port`, `security`, `caCertificate`), `imap` (`host`, `port`, `mailbox`, `security`, `caCertificate`), `pop3` (`host`, `port`, `security`, `caCertificate`); secrets from the manifest (`username`, `password`).
- WP-406b: Mailpit with STARTTLS and its HTTP API, GreenMail with IMAPS and POP3S, the dev-only CA.
- `imapflow` and `nodemailer` (its message composer), approved for the mail channels (ADR-011).

## Deliverables
- `src/local/twins/smtp.ts`: `list` reads, through Mailpit's HTTP API, the messages to the channel's first `to` address and returns each attachment as one file named by its file name (a message without attachments is listed as a file named `(no attachment <n>)` so "No unexpected files" catches it); `clean` deletes the scenario's messages; claim key `smtp:<to address>`.
- `src/local/twins/mailbox.ts` for `imap` and `pop3`: `drop` composes one message (from a fixed runner address, subject from the scenario token, the file as its only attachment with `name` as file name) and appends it over IMAPS to the channel's mailbox (`INBOX` for `pop3`), as the channel's user, trusting the channel's `caCertificate`; `prepare` checks the mailbox holds no message; `clean` deletes messages the scenario left; claim key `mail:<host>:<user>:<mailbox>`. For `pop3`, the IMAPS endpoint of the same GreenMail comes from the runner's environment (`SPUR_HOLDOUT_GREENMAIL_IMAPS`, default `127.0.0.1:3993`), since the channel's settings name only its POP3S port.
- Runner environment `SPUR_HOLDOUT_MAILPIT_API_URL` (default `http://127.0.0.1:8025`), validated at start.
- Dependencies `imapflow` and `nodemailer` added to this package only; the license gate passes.

## Acceptance criteria
- [ ] AC1 A synthetic scenario that drops a file into an `imap` inbound channel (cron schedule) and expects it, translated, as an attachment on an `smtp` outbound channel passes against the compose twins (integration tag).
- [ ] AC2 The same drop into a `pop3` inbound channel is received (integration tag).
- [ ] AC3 Every runner connection to the mail twins uses TLS 1.2 or later with chain validation against the channel's CA; a twin offering no TLS fails the setup (REQ-SEC-004).
- [ ] AC4 A mailbox that holds a message when the scenario starts fails the setup; messages the scenario left are removed when it ends.
- [ ] AC5 An `smtp` file sent twice, or a message without attachment, fails "No unexpected files".
- [ ] AC6 No report line or log holds a secret, an address, a subject or message content.

## Test plan
- Unit tests for message composition, attachment naming and claims, with stub clients.
- Integration tests (integration tag) against the compose Mailpit and GreenMail.

## Out of scope
- `ses-in` (Q-339); messages with several attachments (format 1 drops one file per message).
- Mail faults (CR-037, WP-314n).

## Size
About 700 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
