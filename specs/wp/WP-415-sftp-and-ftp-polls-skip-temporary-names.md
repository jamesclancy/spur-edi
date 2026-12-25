# WP-415: `sftp`, `ftp` and `ftps` polls skip temporary upload names
Phase: P4 · Packages: packages/channels (`sftp/inbound.ts`, `ftp/inbound.ts`, `poll.ts` if the shared classification is the right place, their tests) · Depends on: WP-403, WP-404, WP-413
Requirements: REQ-CH-002, REQ-CH-001; section 11 rows `sftp`, `ftp`, `ftps`; section 8 stage 1 "Receive"; follow-up of PR #262

## Goal
An inbound `sftp`, `ftp` or `ftps` poll never picks up a file that is still being uploaded under a temporary name. `localdir`, `s3` and `ses-in` already skip names made by `tempName` (`isTempName`); the SFTP and FTP polls do not. Today the default `minAgeSeconds` of 60 and the second-sighting rule hide this most of the time, but with a low `minAgeSeconds` a poll during an upload-then-rename takes `.<name>.spur-tmp`.

## Inputs
- `packages/channels/src/filename.ts`: `tempName`, `isTempName`.
- `packages/channels/src/sftp/inbound.ts` and `ftp/inbound.ts`: each lists the inbound folder and yields every regular file.
- `packages/channels/src/localdir/adapter.ts` (`.filter((e) => e.isFile() && !isTempName(e.name))`) as the pattern to follow.

## Deliverables
1. The `sftp` and `ftp`/`ftps` inbound listings drop names `isTempName` matches before classification, filtering and the stability check, in one place shared by both if `poll.ts` is that place.
2. A skipped temporary name is never moved, deleted or archived by a post-action, and is not counted as a candidate in poll logs.

## Acceptance criteria
- [ ] AC1 An `sftp` inbound folder holding `.orders.edi.spur-tmp` and `orders2.edi`, polled with `minAgeSeconds: 0`, yields only `orders2.edi`; written first, it fails on main (REQ-CH-002).
- [ ] AC2 The same for `ftp` and for `ftps` (REQ-CH-002).
- [ ] AC3 After the partner renames the temporary file to `orders.edi`, the next polls pick it up under the normal stability rule (REQ-CH-002).
- [ ] AC4 With post-action `delete` or `move`, the temporary file is left where it is (REQ-CH-002).
- [ ] AC5 A file whose name only resembles a temporary name (`orders.spur-tmp` without the leading dot, or `..spur-tmp`) is still picked up, matching `isTempName`.

## Test plan
- Unit tests with the in-memory SFTP and FTP stubs; one integration case per protocol against the compose twins if the suite already has a poll case there.
- Test names carry the ids, for example `REQ-CH-002 an sftp poll skips a temporary upload name`.

## Out of scope
- Partner-specific temporary naming conventions (for example `.part` or `.filepart`); partners use the channel's name filter.

## Size
About 150 to 300 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
