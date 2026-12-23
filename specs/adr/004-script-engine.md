# ADR-004: Script engine

Status: Proposed — decide in P6 (WP-610; moved from G2 on 2026-12-23, Q-251)
Date: 2026-12-21
Deciders: (gatekeeper to fill in)
Spec refs: D-05; REQ-SCR-014; section 5 rows Script sandbox, Script compiler; section 4 ports; REQ-SCR-012, REQ-SCR-015, REQ-SEC-007; Q-003

## Context
- Mapping and hook scripts are tenant-written TypeScript and must run sandboxed (section 10, REQ-SCR-012). The escape suite (REQ-SCR-015) runs on every build (REQ-SEC-007).
- D-05 (section 20) leaves the engine open until P6 (WP-610), where the budget is measured on a real Lambda; it was G2 until 2026-12-23 (Q-251).
- REQ-SCR-014 sets the performance budget: a 1,000-line ORDERS to JSON mapping runs in under 300 ms warm on a 1,024 MB arm64 Lambda. If QuickJS misses the budget at G2, ADR-004 switches the `ScriptRuntime` port to isolated-vm.
- Section 5 wants WASM isolation, no native build, and a sandbox that runs in Lambda.
- Section 4: the script runtime runs inside the process worker in AWS and locally.

## Decision
Working decision until G2 (the spec's default): QuickJS WASM.

| Area | Choice | Version policy |
| --- | --- | --- |
| Script sandbox | quickjs-emscripten, asyncify variant ([repo](https://github.com/justjake/quickjs-emscripten)) | Latest |
| Script compiler | esbuild: TypeScript to one ES2023 bundle | Latest |

The engine sits behind the `ScriptRuntime` and `ScriptSession` interfaces in `packages/ports` (Q-003). One session is opened per translate job and reused across a chunk; each document gets a fresh context, and side effects are buffered in the result.

## Alternatives
- isolated-vm (V8, native build). Not the default: section 5 chooses WASM isolation with no native build that runs in Lambda, and isolated-vm needs a native build. It is the named fallback of REQ-SCR-014 if QuickJS misses the performance budget.

## Consequences
- Callers depend on `ScriptRuntime` only, so switching to isolated-vm is an adapter change, not a contract change: the port was added to `packages/ports` before G0 for exactly this (Q-003).
- The escape suite and the REQ-SCR-014 benchmark must run against whichever runtime is configured.
- esbuild compiles scripts ahead of time, so the sandbox runs plain JavaScript.
- Risk from section 20: QuickJS speed on heavy mappings (translate latency and Lambda cost); mitigated by the G2 performance gate and the isolated-vm fallback behind the `ScriptRuntime` port.

## Revisit when
- P6 (WP-610): the REQ-SCR-014 budget (1,000-line ORDERS to JSON mapping under 300 ms warm on a 1,024 MB arm64 Lambda) is missed on the test account's Lambda. Then the `ScriptRuntime` port switches to isolated-vm. Gate G2 records the local benchmark only.
- The escape suite (REQ-SCR-015) finds a sandbox break that the QuickJS build cannot fix.
