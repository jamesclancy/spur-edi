# WP-714: Envelope override hooks and merged files
Phase: P7 · Packages: packages/engine (`envelope/step.ts`, `envelope/profile.ts`, `flush/stage.ts`, hook session handling, tests) · Depends on: WP-321, WP-306b, WP-306f, WP-325
Requirements: REQ-SCR-012, REQ-ENV-001, REQ-ENV-002, REQ-ENG-040..047; section 8 stage 4 and the `flush` job; CR-030; Q-388; Q-748; P7 backlog (`specs/backlog/P7.md`), entries of 2026-12-25: #293 (WP-321) "envelope override hooks for merged files (Q-388 option 2)"; #293 (WP-321) "a `window` batch opened before its profile got an override hook flushes without overrides"; #293 review "EDIFACT profile with no `groups` ... one hook session per job ... AC7 tested only on the 997"

## Goal
Merged files never leave without the overrides their profile asks for, and the EDIFACT `groups` defect
is gone. If Q-748 is answered as recommended, the flush stage runs the profile's override hook once per
batch on the first member document, in one hook session per flush job that is always closed, and the
enqueue-time refusal of Q-388 is removed. Until then (or if Q-748 is declined) the flush stage reads the
profile at flush time and, when it names an override hook, fails the merged file with `CONFIG_INVALID`
(`SPEC-Q-388`) instead of writing it without overrides. Either way an override hook that sets both UNG
ids in a profile without `groups` no longer switches UNG/UNE wrapping on.

## Inputs
- `packages/engine/src/envelope/step.ts:379-388` (the refusal), `envelope/profile.ts:134-145` (`setPath` creates `groups`), `flush/stage.ts` (no hook code), `test/acks/override-hook.test.ts`, `test/envelope/support.ts`.
- Q-388, Q-748 (its answer selects the variant).

## Deliverables
1. Flush-time profile check (both variants) or flush-time hook run (Q-748 option 2), marked `// Q-748`.
2. `setPath` no longer creates `groups` for UNG ids; override values for UNG elements apply only when the profile has `groups`, otherwise they are ignored with a warning log line naming the field.
3. Tests that count hook sessions opened and closed per job, for the envelope step and the flush stage.
4. AC7 of WP-321 (overrides on generated acknowledgements) tested for 999 and CONTRL as well as 997.

## Acceptance criteria
- [ ] AC1 A `window` batch opened before its profile got an override hook does not flush without overrides: it either runs the hook (Q-748 option 2) or ends `error` with `CONFIG_INVALID` (conservative variant) (backlog #293).
- [ ] AC2 With Q-748 option 2: a `per-run` and a `window` batch get the hook's fields from the first member in member order, the hook runs once per batch, and a hook error fails the merged file with the hook's code.
- [ ] AC3 An EDIFACT profile without `groups` and a hook that sets both UNG sender and recipient ids writes no UNG/UNE; with `groups` it writes them with the hook's values (backlog #293 review).
- [ ] AC4 Exactly one hook session is opened per process job and per flush job that runs hooks, and it is closed on success and on failure (backlog #293 review).
- [ ] AC5 Generated 999 and CONTRL acknowledgements carry the override hook's fields, as 997 already does (WP-321 AC7).

## Test plan
Engine unit tests and memory-stack tests for both variants (the conservative one behind the Q-748 marker until the answer).

## Out of scope
Override hooks for TA1 (Q-388 point 2). New hook kinds.

## Size
About 500 to 900 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
