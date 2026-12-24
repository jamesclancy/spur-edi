# WP-202c: Lower `MAX_STACK_BYTES` to 4 MB (Q-252)
Phase: P2 · Packages: packages/script-runtime (src/sandbox/runtime.ts and tests) · Depends on: WP-202, WP-207
Requirements: REQ-SCR-003, REQ-CON-003; Q-235, Q-252 (decided 2026-12-24)

## Goal
A session opened with `stackBytes` of 8 MB, the largest value `scriptLimitsSchema` accepts today (`MAX_STACK_BYTES`), fails every run at setup with `INTERNAL`; 1, 2 and 4 MB work (Q-252). The spec owner decided on 2026-12-24 to lower `MAX_STACK_BYTES` to 4 MB, the largest value measured to work. When this is done, `open` refuses any `stackBytes` above 4 MB with `CONFIG_INVALID`, so a value the worker cannot start with never reaches a run.

## Inputs
- `packages/script-runtime/src/sandbox/runtime.ts`: `MAX_STACK_BYTES` (8 MB), `scriptLimitsSchema` (`stackBytes: positiveInt.max(MAX_STACK_BYTES)`), `WORKER_STACK_FACTOR` and its Q-235 comment. Neither is a frozen contract; `ScriptLimits` in `packages/ports/src/script-runtime.ts` is not changed.
- `packages/script-runtime/test/sandbox/worker-failures.test.ts` (asserts the 8 MB cap), the Q-235 recursion tests in `test/escape/deep-recursion.test.ts` and `test/sandbox/worker.test.ts`.

## Deliverables
1. `MAX_STACK_BYTES = 4 * 1024 * 1024`; its doc comment says 4 MB is the largest value measured to work (Q-252) and gives the worker reserve at the cap (`WORKER_STACK_FACTOR` times 4 MB).
2. The cap test asserts 4 MB; a test opens a session with 4 MB and runs a mapping; a test shows 8 MB is refused.
3. No change to the worker stack factor, the 1 MB default, or the defaults in the engine and the test bench.

## Acceptance criteria
- [ ] AC1 `open` with `stackBytes` of 8 MB, and with 4 MB plus one byte, fails with `CONFIG_INVALID` naming `stackBytes`, before any worker starts (REQ-SCR-003, REQ-CON-003, Q-252).
- [ ] AC2 `open` with `stackBytes` of 4 MB runs a mapping `ok`, and a recursion past 4 MB ends `MAPPING_MEMORY`, not `INTERNAL` (REQ-SCR-003, Q-235).
- [ ] AC3 The Q-235 recursion tests still pass unchanged at the 1 MB default.
- [ ] AC4 No change to `packages/ports/src`.

## Test plan
Unit tests in `packages/script-runtime/test/sandbox/` named with `REQ-SCR-003 Q-252`.

## Out of scope
- Making 8 MB work (Q-252 option 2) or probing the worker at `open` (option 3).
- Letting tenants set `stackBytes`.

## Size
About 30 to 80 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
