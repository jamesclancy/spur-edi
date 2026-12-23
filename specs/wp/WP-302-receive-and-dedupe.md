# WP-302: Receive stage: store first, duplicate policy, archive copy, editype sniffing
Phase: P3 · Packages: packages/engine (receive), packages/channels (common inbound settings only, Q-254), packages/tracking (`keys.ts`, only as CR-029 approves) · Depends on: WP-301, WP-401
Requirements: REQ-ENG-010..014, REQ-ENG-008, REQ-CH-002, REQ-CH-003, REQ-CH-012, REQ-BLOB-001, REQ-BLOB-002, NFR-06, NFR-08, REQ-TRK-001; section 8 stage 1 "Receive" and stage 2 (editype sniffing); section 7 object layout `in/`, `archive/`; section 4 (`FILE_TOO_LARGE`); Q-051, Q-025, Q-254, Q-255

## Goal
The engine implements the `ReceiveSink` that every channel calls (Q-051). Receiving a file stores its bytes under `t/<tenantId>/in/<yyyy>/<mm>/<dd>/<fileArtifactId>` before anything else, then creates the root `file` artifact (direction `in`, stage `received`), then applies the channel's duplicate policy against inbound-seen items. If the channel archives, a copy goes to the archive prefix. Then it sends one process job, or one per chunk when `planChunks` cuts the file (REQ-ENG-008). The sink resolves only after the bytes and the artifact are committed, so a poll touches the remote file only afterwards (REQ-CH-002, NFR-08). Files over the size cap fail with `FILE_TOO_LARGE`. A `sniffEditype` helper implements section 8's auto-detection so the parse stage and the receive stage agree.

## Inputs
- Section 8 stage 1 and stage 2 (sniffing rules: `UNA` or `UNB` EDIFACT, `ISA` X12, `<` XML, `{` or `[` JSON); section 11 REQ-CH-002, 003, 012; section 7 object layout, inbound-seen item, REQ-BLOB-001, 002; NFR-06, NFR-08.
- `packages/channels/src/sink.ts`: `ReceiveSink`, `ReceiveOptions` (caller-chosen `artifactId`, Q-052 and Q-106), `ReceiveResult` (read only; a different shape is raised against WP-401, Q-051).
- `TrackingStore.createArtifact` (conditional put), `recordInboundSeen` (`FirstWrite`), `getInboundSeen`; `BlobStore.put` (write once, SHA-256 in metadata).
- WP-301: framework, `childId`, `sendJobs`, `planChunks`, logger, metrics (`FilesReceived`).
- **Blocked until CR-029 is approved.** CR-029 (Q-025, Q-255) allows `#` in the inbound-seen filename, the control number value and the state key. This package records inbound-seen items for partner filenames that may contain `#`, and is built after CR-029 is approved and applied to `packages/tracking/src/keys.ts`. Applying it is a small change in `packages/tracking` that may be made at the start of this package once approved.
- Q-254 (decided 2026-12-23): the duplicate policy and window go in the common inbound settings (defaults `error` and 30 days); the size cap is an engine environment option (default 50 MB).

## Deliverables
- `createReceiveSink(deps)` implementing `ReceiveSink`:
  1. stream the bytes to the blob store under `in/` with tenant id, artifact id and SHA-256 metadata, enforcing the size cap while streaming (a file over the cap stores nothing and rejects with `FILE_TOO_LARGE`);
  2. create the `file` artifact (filename, channel id, route id from the inbound leg, run id, blob ref, editype when the leg fixes it);
  3. record inbound seen with the duplicate window as TTL; on a duplicate apply the policy: `skip` (artifact completes `discarded` with a `DUPLICATE_FILE` info event), `error` (artifact `error` with `DUPLICATE_FILE`), `allow` (continue);
  4. copy to `archive/<channelId>/<yyyy>/<mm>/<filename>` when `channel.archive` is true (REQ-CH-012);
  5. plan chunks and send the process job or jobs, batched.
  A repeat call with the same caller-chosen artifact id rejects with `CONFLICT` as `ReceiveOptions` documents; each step is idempotent on re-run.
- `sniffEditype(prefix)`: returns `edifact`, `x12`, `xml`, `json` or `undefined` from the first non-whitespace bytes (BOM skipped).
- Receive settings per Q-254: `duplicatePolicy` (`skip` | `error` | `allow`, default `error`) and `duplicateWindowDays` (default 30) added to the common inbound settings in `packages/channels`; the file size cap is an engine option with the 50 MB default.

## Acceptance criteria
- [ ] AC1 The bytes are in the blob store before the artifact exists: a crash injected after the put and before `createArtifact`, then a re-run, gives one object and one artifact (REQ-ENG-010..014, NFR-08).
- [ ] AC2 `receive` resolves only after the object and the artifact are committed; a sink whose put fails rejects, and the poll's post-action is not called (REQ-CH-002, using WP-401's `pollChannel` with a fake adapter).
- [ ] AC3 The stored object's metadata carries tenant id, artifact id and SHA-256, and reading it back verifies the hash (REQ-BLOB-002).
- [ ] AC4 The same name and bytes on the same channel within the window: `skip` gives a `discarded` artifact with no process job; `error` gives an `error` artifact with `DUPLICATE_FILE`; `allow` processes both. Same bytes with another name, or after the window, are not duplicates (REQ-CH-003).
- [ ] AC5 With `archive` on, a copy exists under the archive prefix; with it off, none (REQ-CH-012).
- [ ] AC6 A file at the cap is received; one byte over fails with `FILE_TOO_LARGE` and stores nothing (NFR-06).
- [ ] AC7 A small file sends exactly one process job; a file the chunk planner cuts in three sends three jobs with `chunk` set, in one batch send (REQ-ENG-008, REQ-ENG-009).
- [ ] AC8 `sniffEditype` returns the section 8 editype for `UNA`, `UNB`, `ISA`, `<`, `{` and `[` prefixes, skips a UTF-8 BOM and leading whitespace, and returns `undefined` otherwise (section 8 stage 2).
- [ ] AC9 A repeated receive with the same caller-chosen artifact id rejects with `CONFLICT` and stores no second object (Q-052, Q-106).

## Test plan
- Unit tests in `packages/engine/test/receive/` with memory adapters, the crash-injection wrapper from WP-301 and WP-401's fake channel adapter.
- Settings schema tests in `packages/channels/test/` for the two new fields.

## Out of scope
- Parsing (WP-303). Creating runs, manual submission of uploaded files, and the `ingest` queue handler (WP-309, WP-309b; Q-256).
- Changing `keys.ts` beyond what CR-029 approves.

## Size
About 1,000 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
