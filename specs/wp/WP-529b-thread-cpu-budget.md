# WP-529b: Charge the mapping CPU budget with the worker thread's own CPU time (Q-288)
Phase: P2 · Packages: packages/script-runtime (sandbox host and worker), packages/engine (test only: the Q-288 marker in test/translate/translate.test.ts), specs/sections/10-mapping-scripts.md · Depends on: WP-529, WP-202
Requirements: REQ-SCR-003, REQ-SCR-014, REQ-CON-006; Q-288 (decided 2026-12-24, option 2), Q-237, Q-228, Q-247, Q-248; Q-292 (this plan)

## Goal
REQ-SCR-003 gives a mapping "5 seconds CPU". Today the host charges it in wall-clock time (`performance.now()` less awaited host reads, `cpuUsed` in `packages/script-runtime/src/sandbox/runtime.ts`). On a loaded machine, a mapping is charged for time spent waiting for a core, and it ends `MAPPING_TIMEOUT` where it should end `ok` or `MAPPING_MEMORY` (Q-288). The spec owner chose option 2. The budget is charged with the worker thread's own CPU time, which the worker measures with Node 24 `process.threadCpuUsage()` and publishes to the host through the shared signal buffer between bytecode steps. The Q-237 wall-clock kill stays as a backstop with a larger allowance.

## Inputs
- Q-288 finding and decision. `packages/script-runtime/src/sandbox/runtime.ts`: `cpuUsed(run)`, `RunState` (`budget`, `wallStartedAt`, `wallWaitMs`, `timedOut`), the periodic check, `WALL_CLOCK_ALLOWANCE_MILLIS = 500`, the post-run check, and the outcome order (`timedOut` before `memoryCapped`).
- `packages/script-runtime/src/sandbox/protocol.ts`: `SIGNAL_REPLY`, `SIGNAL_INTERRUPT`, `SIGNAL_SLOTS = 2`, `signal: SharedArrayBuffer`. `packages/script-runtime/src/sandbox/worker.ts`: the interrupt handler that QuickJS calls between bytecode steps, and the point where "the mapping's cpuMillis and wall-clock deadline start".
- The injected host timer (REQ-CON-006 keeps `Date.now()` out of engine code), which tests use to drive the budget.
- Node 24 `process.threadCpuUsage()` (Node.js API docs), which returns the calling thread's user and system CPU microseconds.
- Q-292 (this plan): the size of the backstop allowance.

## Deliverables
- The worker thread records its CPU time at the start of the mapping phase. Inside the interrupt handler (between bytecode steps), at a bounded rate, it writes the CPU microseconds used since then to a new slot of the signal buffer. Grow `SIGNAL_SLOTS` and keep the slot layout in `protocol.ts`. The host reads that slot with `Atomics.load` in its periodic check and in the post-run check. Time the worker spends blocked in `Atomics.wait` for host replies is not CPU time, so Q-248 (host reads are not charged) holds without the `wallWaitMs` subtraction for the CPU budget.
- `cpuMillis` (REQ-SCR-003) is compared with the thread CPU value. Over budget, the host sets `SIGNAL_INTERRUPT` as today, and the outcome is `MAPPING_TIMEOUT`.
- The wall-clock backstop (Q-237) stays and still terminates the worker. Its allowance grows as Q-292 decides (conservative reading: the wall-clock deadline is `2 × cpuMillis`, at least `cpuMillis + 500 ms`). It is one named constant or a derived function, with a doc comment citing Q-288 and Q-292. Its outcome stays `MAPPING_TIMEOUT` with no outputs or side effects.
- Outcome order after the change: a run that hit the memory cap before its thread CPU passed the budget is `MAPPING_MEMORY`. The post-run check marks a timeout only when the thread CPU passed `cpuMillis`, or when the wall-clock backstop fired.
- Tests keep a deterministic budget. The host's CPU reading goes through an injectable source (the default reads the signal slot), so unit tests drive it without real CPU load. One test uses the real `process.threadCpuUsage()` path to prove the slot is written.
- Spec text: REQ-SCR-003 in section 10 says the 5 seconds are the worker thread's CPU time, and the wall-clock deadline is a backstop at the Q-292 allowance.
- `packages/engine/test/translate/translate.test.ts`: the `SPEC-Q-288` memory-bomb case may go back to the default `cpuMillis` if AC3 holds. Otherwise leave it, and say why in the PR.

## Acceptance criteria
- [ ] AC1 A mapping that busy-loops forever ends `MAPPING_TIMEOUT` once its thread CPU passes `cpuMillis`, within one check interval, with no outputs or side effects (REQ-SCR-003).
- [ ] AC2 A mapping whose thread uses less CPU than `cpuMillis`, but whose wall time passes `cpuMillis` because the thread is starved, ends `ok`. Prove it with an injected CPU source that reports less CPU than the wall time (Q-288).
- [ ] AC3 The Q-288 memory bomb (`String(i).repeat(1_000_000)` pushed until the 64 MB cap) ends `MAPPING_MEMORY`, not `MAPPING_TIMEOUT`, when the wall time passes `cpuMillis` while the thread CPU does not (injected source) (Q-288, REQ-SCR-003).
- [ ] AC4 A long native call QuickJS cannot interrupt is still terminated by the wall-clock backstop at the Q-292 allowance, with `MAPPING_TIMEOUT`, and the session recovers for the next document (Q-237).
- [ ] AC5 Time spent awaiting an async host read is charged to neither the CPU budget nor the backstop (Q-248).
- [ ] AC6 The real `process.threadCpuUsage()` path writes a rising value to the signal slot during a busy mapping, and the host reads it.
- [ ] AC7 The WP-207 escape suite and the REQ-SCR-014 local benchmark still pass, with no measurable regression above 5% on the benchmark (REQ-SCR-014).
- [ ] AC8 Section 10 REQ-SCR-003 describes the thread CPU budget and the backstop.

## Test plan
- Unit tests in `packages/script-runtime/test/` with the injected CPU source and the injected host timer. One test runs the real worker with the default source (AC6).
- Run the existing `packages/script-runtime` and `packages/engine` translate suites unchanged.
- Test names carry the ids, for example `REQ-SCR-003 Q-288 AC2 a starved thread under its CPU budget ends ok`.

## Out of scope
- Changing the budget values (5 s CPU, 64 MB) or the `ScriptRuntime` port (`packages/ports/src`, frozen).
- Lambda sizing (P6).

## Size
About 500 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
