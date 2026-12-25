# WP-321: Envelope field override hooks (CR-030 decision 2)
Phase: P3 · Packages: packages/engine (src/envelope/step.ts, src/envelope/profile.ts, src/envelope/write.ts only if the overridden settings must pass through it, src/hooks/ from WP-319, README.md, tests) · Depends on: WP-319, WP-306, WP-306b, WP-306d, WP-308, WP-308a, WP-509b
Requirements: REQ-SCR-012, REQ-SCR-003, REQ-SCR-008, REQ-SCR-009, REQ-ENV-001, REQ-ENV-002, REQ-ENV-003, REQ-ENV-005, REQ-ENG-040..047, REQ-ENG-004, REQ-ACK-001; section 8 stage 4, "Error codes"; CR-030 (`EnvelopeOverrideHook`, "Limits") and decisions 2, 3 and 4; Q-387, Q-388, Q-390 (conservative readings); Q-199, Q-335

## Goal
An envelope profile whose resolved settings name an `overrideHook` lets that hook set some interchange and group header fields per document. The envelope step runs the hook on the outbound document, keeps only the addresses the profile lists in `overridableFields`, writes each value into the settings field it maps to, checks the result against the complete settings schema, and writes the envelope. Control numbers, counts, and dates and times stay engine-owned. Profiles without a hook write exactly as today.

## Inputs
- CR-030 decision 2 and WP-318: `overrideHook`, `overridableFields`, the per-editype map from listable address to settings field, and the engine-owned list (SPEC-Q-387).
- WP-319: the engine's shared hook caller in `src/hooks/`.
- `packages/engine/src/envelope/step.ts` (`#envelope`: `envelopeSettings(config, leg, editype, toPartnerId)`, `writeX12`, `writeEdifact`, `writeTa1`, `forContrl`, the password cache; `#merge` for `per-run` and `window`), `profile.ts` (layer resolution), `packages/domain` `completeEnvelopeSettingsSchema`.
- Q-388 (merged files and acknowledgements), Q-390 (error codes).

## Deliverables
1. **Run.** For a document enveloped in a file of its own (merge `none`) whose resolved settings have an `overrideHook`, the step runs the hook with `input.hook = { kind: 'envelopeOverride' }` and the outbound document, before numbering. Context: the route's code, the document's partners, `envelope.test` from the document; the clock is the step's envelope time (the inbound file's arrival), so a re-run gives the same bytes (REQ-SCR-009).
2. **Apply.** Each returned address must be in the resolved `overridableFields`; an address that is not is `MAPPING_ERROR` naming it (CR-030 "Limits"). Each value replaces the settings field the address maps to (for example `ISA06` to `senderId`, `UNB.S002.0004` to `sender.id`). The result is parsed with the complete settings schema for the editype; a value that fails (for example ISA06 longer than 15 characters) is `MAPPING_ERROR` naming the address (SPEC-Q-387). An empty object changes nothing.
3. **Engine-owned fields.** Control numbers come from counters, counts from the writer, dates and times from the step's clock and the test indicator from the test flag, whatever the hook returns. The writers' existing inputs for these do not change.
4. **Merged legs (SPEC-Q-388).** A document whose leg merges (`per-run`, `window`) and whose resolved profile names an `overrideHook` ends `error` `CONFIG_INVALID` with the message "envelope override hooks need merge policy none" and the leg and profile ids. The flush job is unchanged.
5. **Acknowledgements (SPEC-Q-388).** Generated 997, 999 and CONTRL documents enveloped with a profile that has a hook run it like any document. TA1 does not.
6. **Errors.** A hook error fails that document with the Q-390 code and `details { hookKind: 'envelopeOverride', mappingId, versionId, line, column }`, before any control number is allocated, so no number is used up (CR-030 decision 3, REQ-ENV-003).
7. **README.** The envelope section describes the override rule, the address list and the merge restriction.

## Acceptance criteria
- [ ] AC1 X12: a partner profile listing `ISA06` and `GS02`, whose hook returns `{ ISA06: 'EUDIVISION', GS02: 'EU01' }` for documents with `N1*BY` in the EU, writes those values into ISA06 (padded to 15 as the writer pads) and GS02; another document keeps the profile's values (CR-030, REQ-ENV-001).
- [ ] AC2 EDIFACT: a profile listing `UNB.S002.0004`, with a hook returning `{ 'UNB.S002.0004': '5412345000013' }`, writes that sender id in UNB, and the file parses back with the EDIFACT codec (REQ-ENV-002).
- [ ] AC3 A hook returning an address the profile does not list, or an engine-owned one such as `ISA13`, fails the document with `MAPPING_ERROR` naming the address; ISA13, GS06 and ST02 are never taken from a hook (CR-030 decision 2).
- [ ] AC4 A value that breaks the settings schema (ISA06 of 16 characters) fails the document with `MAPPING_ERROR` naming the address (SPEC-Q-387).
- [ ] AC5 A failing hook uses no control number: the partner's `ctl:x12:isa`, `gs` and `st` counters keep their values (REQ-ENV-003, CR-030 decision 3).
- [ ] AC6 A `per-run` leg with a profile that has an override hook: the document ends `error` `CONFIG_INVALID` with the message of deliverable 4, and no merge member is written (SPEC-Q-388).
- [ ] AC7 A generated 997 to a partner whose X12 profile has a hook gets the overrides; a TA1 does not run the hook (SPEC-Q-388, REQ-ACK-001).
- [ ] AC8 A re-run of the process job after a crash writes the same bytes and reuses the same numbers (REQ-SCR-009, REQ-ENG-004).
- [ ] AC9 The hook gets the document, the partners and `envelope.test`, and `ctx.codes.lookup` works in it (REQ-SCR-012).
- [ ] AC10 Profiles without `overrideHook` write the same bytes as before: the existing envelope, flush and acknowledgement tests pass unchanged (REQ-ENV-005).

## Test plan
- `packages/engine/test/envelope/` with the memory adapter set, profile fixtures in `support.ts` and hook fixtures (AC1 to AC6, AC8 to AC10).
- `packages/engine/test/acks/` for AC7.
- Test names carry the ids, for example `CR-030 decision 2 an override hook cannot set ISA13`.

## Out of scope
- Override hooks for merged files (Q-388 option 2) and any change to the flush job.
- Addresses outside the Q-387 list; passwords never come from a hook (Q-199).
- Filename and filter hooks (WP-319, WP-320).

## Size
About 600 to 900 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
