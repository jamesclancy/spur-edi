# WP-319: Outbound filename hooks at deliver (REQ-CH-001 "or a hook script")
Phase: P3 · Packages: packages/engine (src/deliver/stage.ts, a new src/hooks/ module shared with WP-320 and WP-321, src/dry-run/index.ts, src/runs/resend.ts only if its name rule needs the hook, README.md, tests) · Depends on: WP-209, WP-318, WP-307, WP-410, WP-504c
Requirements: REQ-CH-001, REQ-SCR-003, REQ-SCR-008, REQ-SCR-009, REQ-SCR-012, REQ-ENG-050..055, REQ-ENG-006; section 8 stage 5 "Deliver", "Error codes"; CR-030 (`OutboundFilenameHook`, `HookFileInfo`) and decisions 3 and 4; Q-267; Q-385, Q-389, Q-390 (conservative readings)

## Goal
An outbound channel whose settings name a `filenameHook` sends each file under the name the hook returns. The deliver stage runs the hook in the script sandbox with read-only context, checks the value, and uses it as the remote name. A retry or a resend gets the same name. A failing hook stops the delivery with `MAPPING_ERROR` before anything is sent. `dryRunRoute` shows the same name. This package also adds the engine's shared hook caller, which WP-320 and WP-321 reuse.

## Inputs
- WP-209: `ScriptSession.run` with `bundle.kind: 'hook'`, `input.hook = { kind: 'outboundFilename', file }`, `ScriptResult.hookValue`, and the error outcomes of Q-390.
- WP-318: `parseCommonOutboundSettings(settings).filenameHook`, the hook bundles in `config.mappingBundles` (found by code, highest `version`, Q-385).
- `packages/engine/src/deliver/stage.ts`: `nameOf` (template wins; dates from `artifact.createdAt`; `createCounterAllocator`; passthrough keeps its name), `outgoingFile`, `sendFailed`, `toArtifactError`.
- `packages/engine/src/translate/step.ts`: how it opens a session (`adapters.scripts.open(limits)`), builds the host (`createScriptHost`) and maps outcomes to errors with `details { mappingId, versionId, line, column }` (section 8).
- `packages/engine/src/dry-run/index.ts`: `filenameOf`.

## Deliverables
1. **Hook caller (`src/hooks/`).** One function that, given the stage context, a hook reference, its kind, the input document (or the file information), and the context data, finds the bundle in the snapshot, opens or reuses a session with the tenant's REQ-SCR-003 limits, builds a read-only host (code lists from the snapshot, `state.get` from the tracking store, the given clock, logs), runs the hook and returns the checked `hookValue`. Every non-`ok` outcome becomes a `SpurError` with the Q-390 code and `details { hookKind, mappingId, versionId, line, column }`, line and column when known (CR-030 decision 3, section 8). A reference with no bundle in the snapshot is `CONFIG_INVALID`.
2. **Deliver.** When the channel has a `filenameHook`, `nameOf` calls it with:
   - `file`: the file artifact's `editype`, `messageType`, `id` as `artifactId`, `controlRef`, `businessRef`, and `templateName` (the rendered template, when the channel has one); `filenameHint` unset (SPEC-Q-389);
   - context: the route's code, the `from` and `to` partners of the artifact (code, name, attributes), `envelope.controlRef` and `envelope.test` from the artifact, sender and receiver unset (SPEC-Q-389);
   - clock: the artifact's `createdAt`, as template dates (REQ-CH-001, Q-267);
   - `artifactId` and `randomSeed` from the file artifact id.
   The hook's value is the remote name; it wins over the template and over a passthrough file's original name (SPEC-Q-389). Temp-name upload and rename, and the skip rule of REQ-ENG-006, apply to it unchanged.
3. **Failure.** A hook error ends the file `error` with its code and details, with no send attempt, and does not use the backoff schedule: the mapping codes are not retryable in the error catalogue (REQ-ENG-007), and the backoff is for channel failures. A retry runs the hook again.
4. **Resend.** A resend to the same or another channel names the file by that channel's rule, the hook included, with the original file's `createdAt` as the clock.
5. **Dry run.** `filenameOf` in `dry-run/index.ts` uses the same rule, so `DryRunOutput.filename` shows the hook's name; a failing hook shows no name, as a failing template does.
6. **README.** The deliver section describes the hook rule and its errors.

## Acceptance criteria
- [ ] AC1 A localdir outbound channel with `filenameHook` naming a hook that returns `` `${ctx.partners.to.code}_${file.controlRef}.x12` `` writes the file under that name, and the file artifact's `filename` is that name (REQ-CH-001, CR-030).
- [ ] AC2 The same channel with a template `{messageType}_{artifactId}` also set: the hook gets the rendered template as `templateName` and its own value is used (SPEC-Q-389).
- [ ] AC3 A hook using `ctx.now()` gives the same name on a retry after a failed send and on a resend, both later than the first attempt (REQ-CH-001, Q-267, REQ-SCR-009).
- [ ] AC4 A hook that throws, returns `'a/b'`, or calls `ctx.state.set` ends the file `error` `MAPPING_ERROR` with `details.hookKind` `outboundFilename`, the mapping and version ids, and the line; nothing reaches the channel twin, and no backoff retry is scheduled (CR-030 decision 3, SPEC-Q-390).
- [ ] AC5 A hook over its CPU limit ends the file `MAPPING_TIMEOUT` with the same details (REQ-SCR-003, SPEC-Q-390).
- [ ] AC6 A passthrough route forwarding a file to a channel with a filename hook sends it under the hook's name, not its original name (SPEC-Q-389).
- [ ] AC7 The hook gets the file's editype, message type, control and business references and partners, and `filenameHint` is absent; a hook reading `ctx.codes.lookup` and `ctx.state.get` gets the snapshot's code list value and the stored state value (REQ-SCR-012, SPEC-Q-389).
- [ ] AC8 A resend to another channel with a different hook uses that channel's hook (section 8 "Run modes", Resend).
- [ ] AC9 `dryRunRoute` reports the hook's filename for a route whose outbound channel has a hook (WP-504c).
- [ ] AC10 Channels without a hook behave exactly as before: the existing deliver, dry-run and resend tests pass unchanged (REQ-CH-001).

## Test plan
- `packages/engine/test/deliver/` with the memory adapter set, the localdir twin and hook fixtures compiled by the WP-201 compiler (AC1 to AC8, AC10).
- `packages/engine/test/dry-run/` for AC9.
- Test names carry the ids, for example `REQ-CH-001 CR-030 a filename hook names the file`.

## Out of scope
- Carrying `filenameHint` to deliver (Q-389 option 2, a change request).
- Route filter and envelope override hooks (WP-320, WP-321), apart from the shared caller.
- Channel adapters: they receive the name as today and do not change.

## Size
About 700 to 1,000 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
