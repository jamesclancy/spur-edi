# WP-202: QuickJS host: limits, interrupts, bridge, runtime reuse per chunk
Phase: P2 · Packages: packages/script-runtime, packages/ports (contract/ only, not src/), packages/adapters-local (wiring the `scripts` port) · Depends on: WP-201, WP-003, WP-004; CR-026 approved and applied
Requirements: REQ-SCR-002, REQ-SCR-003 (as amended by Q-228), REQ-SCR-004, REQ-SCR-008, REQ-SCR-012 (read-only hook context), REQ-CON-004, REQ-CON-006, REQ-ARC-002; ADR-004 (QuickJS WASM, working decision until G2); Q-003

## Goal
`@spur/script-runtime` implements the frozen `ScriptRuntime` and `ScriptSession` ports on quickjs-emscripten (asyncify variant). `open(limits)` creates one QuickJS runtime per translate job, reused across a chunk; `run(bundle, input, host)` evaluates the SDK prelude and the compiled bundle in a fresh context per document, passes the input tree in as JSON once, takes outputs back as JSON once, and returns a `ScriptResult` with the outcome, documents, logs and buffered side effects. Every REQ-SCR-003 limit is enforced, the context exposes only SDK globals (REQ-SCR-004), and errors are mapped to TypeScript locations through the WP-201 source map (REQ-SCR-008). A shared contract suite in `packages/ports/contract/` checks any `ScriptRuntime`, so the isolated-vm fallback of ADR-004 can be proven against the same tests. `SPUR_RUNTIME=memory` and `local` get a real `scripts` adapter.

## Inputs
- Section 10 (REQ-SCR-002 to 004, 008, 012), section 4 ports, ADR-004, Q-003.
- `packages/ports/src/script-runtime.ts` (frozen): `ScriptLimits`, `ScriptBundle`, `ScriptInput`, `ScriptHost`, `ScriptResult`, `ScriptOutcome`, `ScriptRuntime`, `ScriptSession`. `packages/ports/src/tracking.ts`: `SideEffects`. Read only.
- WP-201: compiler, bundle ABI, `mapStackTrace` and `resolveSourceLocation`.
- WP-003: `packages/ports/contract/` helpers; `packages/adapters-local/src/create-adapters.ts` (`DeferredPort = 'scripts'`, the `MISSING` list naming WP-202).
- WP-004: error codes `MAPPING_ERROR`, `MAPPING_TIMEOUT`, `MAPPING_MEMORY`, `FIELD_MISSING`.
- **CR-026 must be approved and applied before this package starts.** It adds `'MAPPING_LIMIT'` to the error-code union of `ScriptOutcome` in the frozen `packages/ports/src/script-runtime.ts`, and the code to `packages/domain/src/errors.ts` and section 8. If it is not yet applied when the build starts, stop and report; do not edit the port.
- Decided (2026-12-22): Q-228 (CPU: `MAPPING_TIMEOUT`; memory and stack: `MAPPING_MEMORY`; output documents, chain depth and state writes: `MAPPING_LIMIT`; logs capped at 1,000 entries and 1 MB per document), Q-232 (P2 enforces only the hook read-only rule; hook entry points wait for a CR before P3 hook work).

## Deliverables
- Runtime dependency `quickjs-emscripten` with its asyncify release variant (MIT; allowed by ADR-004 and section 5), added to the catalog; it must pass the license gate.
- `createQuickJsRuntime(options?)` returning a `ScriptRuntime`:
  - `open(limits)`: validates `limits` with Zod, loads the WASM module once per process (cached) and creates one QuickJS runtime with the memory limit (`memoryBytes`) and stack limit (`stackBytes`).
  - `session.run(bundle, input, host)`: a fresh context per document (REQ-SCR-002). Evaluates the SDK prelude, then `bundle.compiledJs` by the WP-201 ABI, then calls the prelude's documented entry with `input.document`, `input.context`, `input.chainDepth` as JSON. The result crosses back once as JSON (REQ-SCR-005) and is validated with Zod and the edi-core `parseTree` before it is returned (REQ-CON-003). The context is disposed after every run, whatever the outcome.
  - `session.close()`: disposes the runtime; later `run` calls fail with `INTERNAL`.
- The prelude slot: an internal interface (documented in the README) that the in-sandbox SDK runtime implements. This package ships a minimal test prelude for its own tests; WP-203 supplies the real one. The host never trusts prelude output: it validates it as above.
- Limits (REQ-SCR-003), all from `ScriptLimits`:
  - CPU: an interrupt handler stops the script after `cpuMillis` and the outcome is `MAPPING_TIMEOUT`. Time for the budget comes from an injected monotonic timer (the default reads the process clock inside this adapter package; REQ-CON-006 keeps `Date.now()` out of engine code).
  - Memory: exceeding `memoryBytes` gives `MAPPING_MEMORY`.
  - Stack: deep recursion past `stackBytes` is contained, with outcome `MAPPING_MEMORY` (Q-228).
  - Output documents (`outputs` plus `emitted`) over `maxOutputDocuments`, state writes over `maxStateWrites`, and a `ctx.chain` when `input.chainDepth` already equals `maxChainDepth`: each stops the run with `MAPPING_LIMIT` (Q-228, CR-026), and the message names the limit.
  - Log entries and their total size are capped per document: 1,000 entries and 1 MB in total; later entries are dropped and one warning entry says how many (Q-228).
- Sandbox globals (REQ-SCR-004): only the SDK binding and standard ECMAScript built-ins. No `fetch`, timers (`setTimeout`, `setInterval`, `queueMicrotask` exposure beyond the language), `process`, `require`, file system, `WebAssembly`, environment or `eval`-style host access. `Date` is replaced with a version fixed to `host.now()` (the run clock); `Math.random` is replaced with a generator seeded from `input.randomSeed`.
- Host bridge: the only functions the context can call map to the `ScriptHost` methods (codes, counter and state reads, `now`, `log`). Async host methods (counter and state reads) are bridged through asyncify so the SDK calls stay synchronous for the mapping. Arguments and return values crossing the bridge are copied, never shared handles, and validated on the host side.
- Outcomes: `skip` and `fail` from the prelude become `{ kind: 'skip' }` and `{ kind: 'fail', tenantCode, message }`. Limit breaches become `{ kind: 'error' }` with `MAPPING_TIMEOUT`, `MAPPING_MEMORY` or `MAPPING_LIMIT` as above. Uncaught errors become `{ kind: 'error', code: 'MAPPING_ERROR' }`, or `FIELD_MISSING` when the SDK raised it, with `location` from `mapStackTrace` over the bundle's source map (REQ-SCR-008). Messages are safe: no host paths, no payload content.
- Side effects: on any outcome other than `ok` and `skip`, `sideEffects` is empty (`{ counters: [], state: [] }`), so nothing a failed document did can be committed (REQ-SCR-006).
- Hook bundles (`bundle.kind === 'hook'`, REQ-SCR-012): counter allocation and state writes are refused with `MAPPING_ERROR`; a hook bundle uses the `defineMapping` shape until a CR defines hook entry points (Q-232).
- `packages/ports/contract/script-runtime.ts`: a shared contract suite for any `ScriptRuntime`, written against the port only, covering AC1 to AC9 with small scripts compiled by WP-201. Run against the QuickJS runtime in `packages/script-runtime`.
- `packages/adapters-local`: the `scripts` port wired to the QuickJS runtime for `memory` and `local`; `DeferredPort` and the `MISSING` entry for WP-202 removed; `LocalAdapterSet` becomes the full `AdapterSet` for `memory`.

## Acceptance criteria
- [ ] AC1 One `open` gives one QuickJS runtime. Two `run` calls in the same session get fresh contexts: a global set by the first document is not visible to the second (REQ-SCR-002).
- [ ] AC2 An infinite loop stops with `MAPPING_TIMEOUT` within `cpuMillis` plus a documented tolerance, and the session stays usable for the next document (REQ-SCR-003).
- [ ] AC3 Allocating past `memoryBytes` gives `MAPPING_MEMORY`. The session stays usable for the next document (REQ-SCR-003).
- [ ] AC4 Unbounded recursion is contained with `MAPPING_MEMORY` and does not crash the host process (REQ-SCR-003, Q-228).
- [ ] AC5 Producing `maxOutputDocuments + 1` documents, making `maxStateWrites + 1` state writes, and chaining at `chainDepth === maxChainDepth` each stop the run with `MAPPING_LIMIT` and a message naming the limit (REQ-SCR-003, Q-228, CR-026).
- [ ] AC6 Inside the context, `typeof` is `'undefined'` for `fetch`, `setTimeout`, `setInterval`, `process`, `require`, `WebAssembly` and any environment object. `new Date().toISOString()` equals `host.now()`, and `Math.random()` gives the same sequence for the same `randomSeed` and a different one for another seed (REQ-SCR-004).
- [ ] AC7 A script that throws on a known TypeScript line returns `{ kind: 'error', code: 'MAPPING_ERROR' }` with `location` at that TypeScript file, line and column (REQ-SCR-008).
- [ ] AC8 A document whose run fails, errors or times out after buffering counter calls and state writes returns empty `sideEffects` (REQ-SCR-006).
- [ ] AC9 A hook bundle that allocates a counter or writes state gets `MAPPING_ERROR`; reads are allowed (REQ-SCR-012).
- [ ] AC10 Malformed prelude output (a tree failing `parseTree`, a non-JSON value) is rejected by the host with `MAPPING_ERROR` and never returned as a document (REQ-CON-003).
- [ ] AC11 The contract suite in `packages/ports/contract/script-runtime.ts` passes against the QuickJS runtime, and depends on the port types only (Q-003, ADR-004).
- [ ] AC12 `createAdapters('memory', env)` returns an `AdapterSet` with a working `scripts` port; `createAdapters('local', env)` no longer lists the ScriptRuntime as missing (REQ-ARC-002).
- [ ] AC13 `packages/script-runtime` keeps 80% lines and branches; license gate passes with quickjs-emscripten (section 17).
- [ ] AC14 More than 1,000 log entries, or more than 1 MB of log text, in one document keeps the entries up to the cap and adds one warning entry with the dropped count; the run itself is not failed (Q-228).

## Test plan
- Contract suite (AC1 to AC9) in `packages/ports/contract/`, run from `packages/script-runtime/test/`.
- Host-specific unit tests for AC10, timer injection and context disposal; `packages/adapters-local` test for AC12.
- Scripts are compiled with the WP-201 compiler in test setup. The real SDK prelude is not needed: tests use the package's minimal test prelude.
- The full escape suite (prototype tricks, `Function` constructor, bridge flooding, huge strings) is WP-207; this package covers one case per limit.

## Out of scope
- `Doc`, `DocNode` and `MapContext` (WP-203, WP-204). The test bench (WP-205). The escape and performance suites (WP-207).
- An isolated-vm runtime: built only if Gate G2 decides the ADR-004 fallback.
- Committing side effects to the tracking store (the translate stage, WP-305).
- Defining hook entry points (Q-232).
- Editing `packages/ports/src` or the error catalogue: CR-026 is applied before this package starts.

## Size
About 1,400 lines with tests. If it runs over, deliver part 1 (runtime, session, limits, globals, bridge, outcomes; AC1 to AC10, AC13, AC14) and stop; part 2 is the contract suite in `packages/ports/contract/` and the adapters-local wiring (AC11, AC12).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
