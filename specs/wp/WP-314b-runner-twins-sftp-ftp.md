# WP-314b: Holdout runner twin drivers, part 1: the driver interface, `sftp`, `ftp` and `ftps`
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314, WP-310b
Requirements: section 17 "Holdout scenarios", "Digital twins", "Phase gates" (G4); `specs/holdout-format.md` "Twin channels", "Outbound checks", "Running"; REQ-CH-002, REQ-CH-006, REQ-ENG-006; Q-287 points 1 and 2

## Goal
The local target of the holdout runner drives twins through one driver interface, and drives the compose SFTP and FTP twins as well as `localdir`. A scenario whose bundle has `sftp`, `ftp` or `ftps` channels drops files on the remote inbound path and has its outbound files read from the remote outbound path. Today `createLocalTarget` handles `localdir` only and fails every other type with `the local target has no twin for type <type> yet` (Q-287 point 2), which is why 20 of the 27 scenarios of set B cannot run (spec owner, 2026-12-24). WP-314c, WP-314d and WP-314e add the other drivers on the interface defined here.

## Inputs
- `tools/holdout-runner/src/local/target.ts` (`createLocalTarget`, `folderClaims`, `files`, the `channels { id code direction type settings }` query), `src/target.ts` (`Session`, `OutboundFile`, `SetupError`), `src/runner.ts`.
- Channel settings as the API returns them: `sftp` (`host`, `port`, `username`, `hostKeys`, `inboundPath`, `outboundPath`), `ftp`/`ftps` (`host`, `port`, `username`, `inboundPath`, `outboundPath`, `tlsMode`, `caCertificate`, `certificateFingerprints`); secrets from the manifest's `secrets` (`password`, or `privateKey` with `passphrase`).
- `isTempName` from `@spur/channels` (the temporary names outbound adapters upload to).
- The compose twins (`docker/compose.yaml` `sftp`, `ftp`), their dev-only host keys and certificate, `tools/partner-simulator/src/sftp.ts` for an SFTP client used outside the product.
- WP-310b: the local worker serves these types.

## Deliverables
- `src/local/twins/driver.ts`: a `TwinDriver` interface the local target picks by channel type: `claimKey(channel)` (the remote location a scenario must hold alone), `prepare(channel, secrets)` (connect, check the location exists and holds no files), `drop(channel, secrets, name, bytes)`, `list(channel, secrets)` returning `OutboundFile[]` without temporary names, `clean(channel, secrets)` (remove the files the scenario left, top level only), and `close()`. Errors become `SetupError` messages that name channel and type only.
- `src/local/twins/localdir.ts`: today's folder behaviour moved behind the interface, unchanged.
- `src/local/twins/sftp.ts`: with `ssh2-sftp-client`, as the channel's username with the manifest's secret, host key checked against the channel's own `hostKeys` (the runner never connects without the pin). `drop` uploads to a temporary name in `inboundPath` and renames; `list` reads `outboundPath`.
- `src/local/twins/ftp.ts`: with `basic-ftp`, passive mode, explicit or implicit TLS for `ftps` with the channel's `caCertificate` or fingerprints; `drop` and `list` as for SFTP.
- The local target uses the driver registry for every channel the manifest names and every outbound channel of the bundle, generalises `folderClaims` to driver claim keys (`sftp://host:port/path` and the like), and keeps the Q-287 rules: a non-empty location fails the setup, the runner cleans its locations when the scenario ends, and a scenario whose locations are held waits before its worker starts. A type without a driver still fails with the Q-287 symptom.
- Dependencies: `ssh2-sftp-client` and `basic-ftp`, both approved for channel twins (ADR-011, Q-050) and in the workspace catalog, added to this package only; the license gate passes.

## Acceptance criteria
- [ ] AC1 A synthetic scenario (in `test/fixtures/`, not a holdout scenario) with an `sftp` inbound channel (cron schedule) and an `sftp` outbound channel on the compose twin passes: the drop is received on the schedule, and the expected outbound file is found and compared (format "Twin channels", integration tag).
- [ ] AC2 The same with `ftp`, and with `ftps` in explicit TLS mode, against the compose FTP twin (integration tag).
- [ ] AC3 An outbound file delivered twice to an `sftp` twin, and a file that no expectation covers, fail the scenario with the format 1 "Outbound checks" symptoms; a file under a temporary name is never read (REQ-ENG-006).
- [ ] AC4 A twin location that holds a file when the scenario starts fails its setup with `channel <code>: the twin location is not empty`; files the scenario left are removed when it ends, also when it fails.
- [ ] AC5 Two scenarios in parallel whose channels name the same remote path never overlap: the second waits until the first has ended, before its worker starts and its time budget begins.
- [ ] AC6 A channel whose pinned host key does not match the twin fails the setup with `channel <code>: twin host key does not match` and sends no credentials; a wrong secret fails with `channel <code>: twin refused the login` (REQ-CH-006).
- [ ] AC7 No report line, error or log holds a secret, a remote file's bytes or a remote path (section 17 reporting rule).
- [ ] AC8 Coverage of `tools/holdout-runner` stays at 80% lines and branches.

## Test plan
- Unit tests for the driver registry and claim keys, the localdir driver (unchanged behaviour), and the SFTP and FTP drivers against in-process stubs where `packages/channels/test` already has them (`sftp-memory.ts`, `ftp-stub.ts`) or small new ones.
- Integration tests (integration tag) against the compose twins with synthetic scenarios.

## Out of scope
- `s3`, `as2` (WP-314c), `http-in`, `http-out` (WP-314d), `smtp`, `imap`, `pop3` (WP-314e).
- Triggering polls: a pull channel is received on its bundle schedule (Q-336).
- Per-scenario bindings of remote paths (CR-037, WP-314g).

## Size
About 1,000 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
