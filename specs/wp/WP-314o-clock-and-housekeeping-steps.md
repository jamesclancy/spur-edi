# WP-314o: Holdout format 2: clock and housekeeping steps
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-310c, WP-314k
Requirements: CR-037 section 12 and decision points 2 and 5 (as approved); REQ-ACK-004, REQ-ENG-006, REQ-CON-006; section 8 deliver backoff; section 16 "Operations" (15-minute pass)

> CR-037 was approved on 2026-12-24, with decision point 2 (the clock hook of WP-310c) as suggested.

## Goal
Scenarios can move their stack's clock forward and run the housekeeping pass now, so acknowledgement deadlines, overdue sweeps and delivery backoff are tested in seconds rather than in real time.

## Inputs
- CR-037 section 12 (`clock` with `advanceSeconds`, `housekeeping`) and decision point 5 (local only).
- WP-310c: `clock` options of `startLocalWorker` and `startLocalApi`; `LocalWorker.housekeeping`.
- WP-314k: the scenario's worker child process (IPC) and in-process API.
- `JobQueue.send(queue, jobs, { delaySeconds })` (section 4): delays the worker asks for.

## Deliverables
- A per-scenario offset clock (system time plus the scenario's advance) given to the scenario's API and, over IPC, to its worker child.
- `clock` steps add `advanceSeconds` (positive, bounded at 30 days per step); the advance is never undone.
- A `JobQueue` wrapper in the adapter set the runner passes to the worker child and the API: a send without delay goes straight to the queue; a send with `delaySeconds` is held by the wrapper with its due time on the scenario's clock and sent, without delay, once that clock reaches it, so a `clock` step releases every held send it passes. Held sends live in the runner's main process (the worker child hands delayed sends over IPC), so killing the worker child (WP-314n) loses no message the product had already handed to the queue port. No product change.
- `housekeeping` steps call the worker child's run-now pass and wait for it to finish.
- On `--target aws`, these steps fail with `step <n> (<do>): not available on target aws`.
- Gate entries switched on (WP-314f).

## Acceptance criteria
- [ ] AC1 A file sent to a partner with a 60-minute SLA, then `clock` 3,700 seconds and `housekeeping`, has `ackState` `overdue` within the step's wait (REQ-ACK-004).
- [ ] AC2 A delivery that fails once is retried at its next backoff step after a `clock` step past it, without waiting the backoff in real time, and "No unexpected files" holds (REQ-ENG-006, section 8 backoff).
- [ ] AC3 Two scenarios in parallel, one advancing its clock, do not see each other's time.
- [ ] AC4 A `clock` step with 0, a negative value or more than 30 days is rejected at load (exit 2).

## Test plan
- Unit tests for the offset clock and the delay wrapper with fakes.
- Integration tests (integration tag) on the local stack.

## Out of scope
- Moving time back; clock control on AWS.

## Size
About 600 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
