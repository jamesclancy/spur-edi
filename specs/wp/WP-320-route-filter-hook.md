# WP-320: Route filter hooks on outbound legs (CR-030 decision 1)
Phase: P3 · Packages: packages/engine (src/envelope/leg.ts, src/envelope/step.ts, src/hooks/ from WP-319, README.md, tests) · Depends on: WP-319, WP-306, WP-306b, WP-504c
Requirements: REQ-SCR-012, REQ-SCR-003, REQ-SCR-008, REQ-SCR-009, REQ-ENG-040..047, REQ-ENG-004, REQ-ACK-002; section 8 stage 4 "Envelope" ("Pick the outbound leg whose filters match ...; first match by `seq`"), "Error codes"; CR-030 (`RouteFilterHook`) and decisions 1, 3 and 4; Q-386, Q-390 (conservative readings)

## Goal
An outbound leg can carry a filter hook as one more condition. When the envelope step picks a leg, a leg whose section 8 filters match and whose route names a filter hook for its `seq` is chosen only if the hook returns `true` for the parsed document. Otherwise the step goes on to the next leg by `seq`, and a document no leg takes still ends `NO_OUTBOUND_LEG`. Legs without a hook are picked exactly as today.

## Inputs
- CR-030 decision 1: the hook applies to an outbound leg only, as an extra condition after the section 8 filters; it gets the parsed document and decides whether this leg sends it.
- WP-318: `route.settings.outboundLegFilters` (SPEC-Q-386), hook bundles in the snapshot.
- WP-319: the engine's shared hook caller in `src/hooks/`.
- `packages/engine/src/envelope/leg.ts` (`selectOutboundLeg`, synchronous today), `step.ts` (`#document`: `doc.leg ?? selectOutboundLeg(...)`, the `NO_OUTBOUND_LEG` failure, the retry rule for retryable errors), `OutboundDocument` (`artifact`, `tree`, `grammar`, `leg`).

## Deliverables
1. **Leg choice.** Leg selection walks the legs by `seq` as today. For each leg whose filters match, it looks up the route's `outboundLegFilters` entry for that `seq` (SPEC-Q-386). With no entry, the leg is chosen. With one, the hook runs with `input.hook = { kind: 'routeFilter' }` and the outbound document (`editype`, `messageType`, `tree`). `true` chooses the leg; `false` moves on. The hook runs only for legs whose other filters matched, in `seq` order, and stops at the first leg chosen.
2. **Context.** The route's code; the document's `from` and `to` partners; `envelope.test` from the document, `controlRef`, sender and receiver unset (nothing is numbered yet); the clock of the envelope step (the time the inbound file arrived, as the step uses for envelope dates), so a re-run decides the same way (REQ-SCR-009).
3. **Fixed legs.** A document whose leg is already set (`doc.leg`, for example a generated acknowledgement on the partner's acknowledgement leg) is not filtered: its hook does not run.
4. **Errors.** A hook error fails that document with the Q-390 code and `details { hookKind: 'routeFilter', mappingId, versionId, line, column }`; other documents of the job carry on, as with other envelope failures (CR-030 decision 3). The document does not fall through to the next leg on an error.
5. **Dry run.** `dryRunRoute` runs the real envelope step, so it shows the leg the hook picks; a test proves it.
6. **README.** The envelope section describes the filter hook and its `seq` key.

## Acceptance criteria
- [ ] AC1 A route with legs 1 and 2 matching every document, and a filter hook on leg 1 that returns `true` when `BGM 1004` starts with `EU`: an `EU…` document goes out on leg 1's channel and another document on leg 2's (CR-030 decision 1, section 8 stage 4).
- [ ] AC2 With the hook on the only matching leg returning `false`, the document ends `error` `NO_OUTBOUND_LEG` as today (REQ-ENG-040..047).
- [ ] AC3 The hook is not run for a leg whose editype, message type, partner, group or test filter does not match, nor for legs after the chosen one; a test counts hook runs (CR-030 decision 1).
- [ ] AC4 A generated 997 sent on its partner's acknowledgement leg is not filtered, even when that leg has a filter hook that returns `false` (REQ-ACK-002).
- [ ] AC5 A hook that throws or returns `'yes'` fails only that document with `MAPPING_ERROR` and `details.hookKind` `routeFilter`; the other documents of the same file are enveloped (CR-030 decision 3, SPEC-Q-390).
- [ ] AC6 A merged leg (`per-run`) with a filter hook: documents the hook accepts join the batch, others go to the next leg (REQ-ENG-040..047, WP-306b).
- [ ] AC7 A re-run of the process job after a crash picks the same legs (REQ-SCR-009, REQ-ENG-004).
- [ ] AC8 `dryRunRoute` with the AC1 route reports leg 1's channel for the `EU…` sample (WP-504c).
- [ ] AC9 Routes without `outboundLegFilters` give the same results as before: the existing envelope, merge and dry-run tests pass unchanged.

## Test plan
- `packages/engine/test/envelope/` with the memory adapter set and hook fixtures (AC1 to AC7, AC9).
- `packages/engine/test/dry-run/` for AC8.
- Test names carry the ids, for example `CR-030 decision 1 a filter hook declines a leg and the next leg takes the document`.

## Out of scope
- Filter hooks on inbound legs (CR-030 decision 1 rules them out).
- Moving the setting to a leg settings column (Q-386 option 2, a change request).
- Filename and override hooks (WP-319, WP-321).

## Size
About 500 to 800 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
