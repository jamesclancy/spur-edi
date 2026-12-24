# WP-209: The script runtime runs hook bundles and checks what they return (CR-030)
Phase: P3 · Packages: packages/mapping-sdk (src/runtime: define.ts, run.ts, services.ts, index.ts, prelude; tests), packages/script-runtime (src/sandbox: runtime.ts, worker.ts, bootstrap.ts, result.ts, bridge.ts; README.md; tests), packages/ports (contract/script-runtime.ts only, not src/), packages/domain (the remote filename rule, src/limits.ts or a new src/filename.ts, and its test), packages/channels (src/filename.ts: use the domain rule, no behaviour change) · Depends on: WP-208, WP-202b, WP-202c, WP-529b
Requirements: REQ-SCR-002, REQ-SCR-003, REQ-SCR-004, REQ-SCR-005, REQ-SCR-008, REQ-SCR-009, REQ-SCR-012, REQ-SCR-015, REQ-CH-001; section 8 "Error codes"; CR-030 "Port", "Limits" and decisions 2 and 3; Q-232, Q-390

## Goal
`ScriptSession.run` runs a bundle of kind `hook`. The sandbox provides `defineHook`, calls the hook's own function with a read-only `HookContext`, and returns the value in `ScriptResult.hookValue` after checking it against the hook's kind. Callers in the engine (WP-319 to WP-321) get either a valid value or a typed error with the hook's source location. Mappings run exactly as before.

## Inputs
- WP-208: `HookKind`, `HookFileInfoData`, `ScriptInput.hook`, `ScriptResult.hookValue`, the SDK hook types.
- `packages/mapping-sdk/src/runtime/run.ts` (`runMapping`, `RunInput.kind`, `RunResult`, `Stop`, `deepFreeze`), `define.ts` (`defineMapping` shape check), `services.ts` (the context core: codes, counters, state, log, now, fmt).
- `packages/script-runtime/src/sandbox/runtime.ts` (`bundleSchema`, `inputSchema`, `readOnly: bundle.kind === 'hook'`), `bridge.ts` (the Q-232 read-only check), `result.ts` (result checks and error mapping), `worker.ts`, `bootstrap.ts` (SDK binding), the source-map resolution (REQ-SCR-008).
- `packages/channels/src/filename.ts`: the remote filename check (`ILLEGAL`, 255 characters, non-empty) that `renderFilename` output already meets.
- `packages/ports/contract/script-runtime.ts` (the shared runtime suite and its harness `compile(source, kind)`).

## Deliverables
1. **`defineHook` in the sandbox.** The SDK runtime exports `defineHook`, which checks the shape (an object; `kind` one of the three; the kind's function present: `filename`, `matches` or `fields`) and returns its argument. A bad shape is `MAPPING_ERROR`.
2. **Hook entry.** For `bundle.kind === 'hook'` the runtime requires `input.hook`, else `CONFIG_INVALID` from the input check, and `input.hook.kind`. It loads the default export and checks it is a `defineHook` result whose `kind` equals `input.hook.kind`; otherwise `MAPPING_ERROR` (CR-030 "Port"). It then calls:
   - `outboundFilename`: `filename(file, ctx)` with `file` built from `input.hook.file` (required for this kind, else `CONFIG_INVALID`), frozen. `input.document` is not read; callers pass the file's editype and message type with an empty tree.
   - `routeFilter`: `matches(doc, ctx)` with the input document as a `Doc`.
   - `envelopeOverride`: `fields(doc, ctx)` with the input document as a `Doc`.
   A mapping bundle given `input.hook`, or a hook bundle whose default export is a `defineMapping` result, is `MAPPING_ERROR`.
3. **Read-only context.** `HookContext` has `route`, `partners`, `envelope`, `codes`, `state.get`, `log`, `now`, `fmt`, `fail`, and nothing else (REQ-SCR-012). The input `Doc` is the hook's own copy; nothing written to it leaves the sandbox. For hooks the runtime uses 0 for `maxOutputDocuments`, `maxChainDepth` and `maxStateWrites`, whatever the session's limits; memory, CPU and stack limits stay as opened (CR-030 "Limits").
4. **Return checks (CR-030 "Limits").** The value is checked inside the runtime, before the result leaves the session:
   - `outboundFilename`: a string that passes the remote filename rule (non-empty, at most 255 characters, none of the characters `renderFilename` refuses). The rule moves from `packages/channels/src/filename.ts` to `packages/domain` as one exported function, and channels calls it, so templates and hooks share it.
   - `routeFilter`: a boolean (`true` or `false`, no coercion).
   - `envelopeOverride`: a plain object whose keys match the address syntax of Q-387 (X12 `^[A-Z][A-Z0-9]{1,2}[0-9]{2}$`, EDIFACT dotted form) and whose values are strings. Whether an address is allowed by the profile is checked by the caller (WP-321), which knows the profile.
   A value that fails is `MAPPING_ERROR` with the location of the hook function's `return` when the source map gives one.
5. **Result.** A successful hook run returns `outcome: { kind: 'ok' }`, `hookValue`, the logs, and empty `outputs`, `emitted`, `chained` and side effects.
6. **Errors (CR-030 decision 3, SPEC-Q-390).** A thrown error, a wrong export or kind, an invalid return and a counter or state write call (Q-232) are `MAPPING_ERROR`. Limit breaches stay `MAPPING_TIMEOUT` or `MAPPING_MEMORY`, `ctx.fail` stays `fail` (the caller's `MAPPING_FAILED`) and `require` stays `FIELD_MISSING`. Every error outcome carries the source location when known. The `ScriptOutcome` type does not change.
7. **Contract suite.** `packages/ports/contract/script-runtime.ts` gains hook cases that any `ScriptRuntime` implementation must pass (the isolated-vm fallback of ADR-004 included).
8. **README.** `packages/script-runtime/README.md` describes hook runs, the return checks and the error table.

## Acceptance criteria
- [ ] AC1 A filename hook returning `` `ORD_${file.controlRef}.edi` `` gets `hookValue` `"ORD_000000123.edi"` for a file with that control reference; `outputs`, `emitted`, `chained` and side effects are empty (REQ-SCR-012, CR-030).
- [ ] AC2 A route filter reading `doc.value('BGM', '1004')` returns `true` for one input and `false` for another; an envelope override returns `{ ISA06: 'ACME' }` as `hookValue` (CR-030).
- [ ] AC3 Return checks: a filename `''`, `'a/b'`, a 256-character name, or a number; a filter returning `1` or `'true'`; an override returning an array, a non-string value or a malformed address key: each is `MAPPING_ERROR` with a location (CR-030 "Limits", Q-387).
- [ ] AC4 The remote filename rule has one implementation in `packages/domain`. The existing `packages/channels` filename tests pass unchanged (REQ-CH-001).
- [ ] AC5 A hook bundle whose default export is a `defineMapping` result, a `defineHook` of kind `routeFilter` run with `input.hook.kind` `outboundFilename`, and a mapping bundle given `input.hook` are each `MAPPING_ERROR` (CR-030 "Port").
- [ ] AC6 In a hook, `ctx.emit`, `ctx.chain`, `ctx.skip`, `ctx.newDoc`, `ctx.counters`, `ctx.state.set` and `ctx.state.delete` are `undefined`; a hook that calls one anyway (through a cast), or reaches the host's counter or state write bridge, ends `MAPPING_ERROR` with no side effects; `ctx.state.get`, `ctx.codes.lookup`, `ctx.now()`, `ctx.fmt` and `ctx.log` work, and logs come back in the result (REQ-SCR-012, Q-232).
- [ ] AC7 An infinite loop in a hook is `MAPPING_TIMEOUT` and a memory bomb is `MAPPING_MEMORY`, within the session's limits; `ctx.fail('X1', 'm')` comes back as a `fail` outcome with tenant code `X1`; `doc.require` on a missing field is `FIELD_MISSING` (REQ-SCR-003, SPEC-Q-390).
- [ ] AC8 Errors carry the TypeScript file, line and column of the hook source (REQ-SCR-008).
- [ ] AC9 The same hook, input and clock give the same `hookValue` on every run; `Date` and `Math.random` are the replaced versions (REQ-SCR-004, REQ-SCR-009).
- [ ] AC10 The sandbox escape suite runs its cases against a hook bundle too and stays contained (REQ-SCR-015).
- [ ] AC11 The contract suite's hook cases pass on the QuickJS runtime; every existing mapping test, the test bench tests and the engine tests pass unchanged.

## Test plan
- Unit tests in `packages/mapping-sdk/test/sdk-runtime` for `defineHook` and the hook entry (AC1, AC2, AC5, AC6).
- `packages/script-runtime/test` for the sandbox path (AC3, AC7 to AC10), with fixtures under `test/fixtures/hooks/`.
- Contract cases in `packages/ports/contract/script-runtime.ts`, run from `packages/script-runtime` (AC11).
- `packages/domain` and `packages/channels` tests for AC4.
- Test names carry the ids, for example `REQ-SCR-012 CR-030 a filter hook must return a boolean`.

## Out of scope
- Calling hooks from the engine, finding them in the snapshot, settings (WP-318 to WP-321).
- Checking override addresses against a profile's list (WP-321).
- Hook test cases in the test bench or the mapping studio (Q-385).
- Any frozen contract change (WP-208 made them).

## Size
About 900 to 1,200 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
