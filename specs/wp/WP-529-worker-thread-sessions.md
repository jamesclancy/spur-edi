# WP-529: Worker-thread script sessions with a wall-clock kill (Q-237, Q-235)
Phase: P2 · Packages: packages/script-runtime (sandbox host), packages/ports (contract/ only, not src/) · Depends on: WP-202, WP-203
Requirements: REQ-SCR-002, REQ-SCR-003 (as amended 2026-12-22), REQ-SCR-004, REQ-SCR-008, REQ-SCR-009, REQ-SCR-014; ADR-004; Q-235 and Q-237 (decided)

## Goal
A mapping can't hold a worker for longer than its deadline, and the 1 MB stack limit is exact. Q-237 found that long native calls such as `JSON.parse` aren't interrupted by QuickJS: 800 calls held a worker for 58 s on a 200 ms budget. Q-235 found that Node's own thread stack overflows before QuickJS's 1 MB check. The spec owner decided that each script session runs in a worker thread:
- the host terminates the thread when a per-run wall-clock deadline passes;
- the thread gets a stack large enough for QuickJS's own check to fire first.

## Inputs
- Q-235 and Q-237 with their decisions; REQ-SCR-003 in section 10, as amended.
- WP-202's runtime in `packages/script-runtime/src/sandbox/`, and its README (bundle ABI, bridge, limits, host-side enforcement).
- WP-203's prelude and in-sandbox SDK. The `ScriptRuntime` port in `packages/ports/src/script-runtime.ts` is frozen and must not change.
- The contract suite in `packages/ports/contract/script-runtime.ts`.

## Deliverables
- **Session per thread:** each `ScriptSession` owns one `worker_threads` Worker that holds the QuickJS instance. The WASM module is compiled once per process and shared with workers where Node allows it.
- **Bridge:**
  - Host bridge calls (code lists, counters, state, log, chain, now) cross the thread boundary as messages. The host keeps every check host-side: limits, buffering, Zod validation.
  - Host failures still end the run as `SpurError` `INTERNAL`, which the script can't catch.
- **Wall-clock deadline:**
  - Each run has a wall-clock deadline: `cpuMillis` plus a host allowance, as a named constant with a test.
  - When the deadline passes, the host terminates the worker and the run gives `MAPPING_TIMEOUT` with no outputs or side effects.
  - The session starts a new worker for its next document. Other sessions are unaffected.
  - The post-run CPU check stays.
- **Stack:**
  - The worker's `resourceLimits.stackSizeMb` is sized so QuickJS's `stackBytes` check fires first.
  - Stack overflow gives `MAPPING_MEMORY` and no longer discards the instance.
  - Remove the host-stack-overflow recovery paths that are no longer needed, or keep them as a fallback that is still tested.
- **Lifecycle:** `close()` terminates the worker. No worker outlives its session.
- **Markers:** remove the `SPEC-Q-235` and `SPEC-Q-237` markers or point them at the decisions. Update the README.

## Acceptance criteria
- [ ] AC1 800 `JSON.parse` calls with `cpuMillis: 200` end as `MAPPING_TIMEOUT` within the wall-clock deadline plus 250 ms, with no outputs or side effects, and the session runs its next document (REQ-SCR-003, Q-237).
- [ ] AC2 Unbounded recursion gives `MAPPING_MEMORY` from QuickJS's own check at the configured `stackBytes`, including recursion through a host call and an error getter, and the instance is kept (REQ-SCR-003, Q-235).
- [ ] AC3 The WP-202 contract suite passes unchanged against the threaded runtime (REQ-SCR-002).
- [ ] AC4 A killed worker doesn't affect a concurrent session's run or outcome (REQ-SCR-004).
- [ ] AC5 Host read failures still give `SpurError` `INTERNAL` that the script can't catch, across the thread boundary (WP-202 review).
- [ ] AC6 `close()` leaves no live worker, checked by counting active handles or workers after a run of sessions.
- [ ] AC7 A warm `session.run` of the section 10 example on a small ORDERS document reports p50 and p95 with the thread hop, recorded in the PR as early evidence for REQ-SCR-014. WP-207 owns the 1,000-line benchmark.

## Out of scope
- Changing the frozen port, the bundle ABI or the in-sandbox SDK behaviour.
- The 1,000-line benchmark and the escape suite (WP-207).

## Size
About 500 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
