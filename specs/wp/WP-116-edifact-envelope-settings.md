# WP-116: EDIFACT envelope settings: repetition separator and optional UNB/UNG elements
Phase: P1 · Packages: packages/domain (`config/envelope.ts`), packages/edi-core (EDIFACT writer), packages/test-fixtures · Depends on: WP-108
Requirements: REQ-ENV-002 (as amended by Q-172 and Q-173), REQ-ENV-005, REQ-DB-006, REQ-GRM-006, REQ-GRM-007, REQ-GRM-010; Q-172, Q-173 (decided); Q-199 (open)

## Goal
Partner envelope profiles can set every optional UNB and UNG element REQ-ENV-002 now names, and an EDIFACT repetition separator. `edifactEnvelopeSettingsSchema` gains the fields, profiles inherit them key by key (REQ-ENV-005), and `writeEdifactInterchange` emits each one when set and leaves it empty otherwise. `edifactHeaderFrom` carries them when it rewrites a parsed interchange, so a passthrough keeps routing addresses, priority, acknowledgement request and agreement id. Passwords never enter stored configuration (REQ-DB-006, Q-199).

## Inputs
- Section 12 REQ-ENV-002 as amended on the `docs-question-decisions` branch (PR #56), REQ-ENV-005; section 7 `envelope_profile.settings`; REQ-DB-006.
- Q-172 decision: the settings gain an optional repetition separator, used by the writer in place of the version default. Q-173 decision: S002 0008, S003 0014, S005, 0029, 0031, 0032 and UNG 0058 become optional settings; grouping per run of one message type is confirmed.
- Q-199 (open): passwords are SecretStore references in settings and resolved values in the header; take its conservative reading.
- `packages/domain/src/config/envelope.ts` (`edifactFields`, `edifactParty`), `packages/domain/src/config/secrets.ts` (`withoutSecretKeys`), `packages/edi-core/src/codecs/edifact/index.ts` (`headerSchema`, `writeEdifactInterchange`, `edifactHeaderFrom`, `SPEC-Q-172` and `SPEC-Q-173` markers), the EDIFACT reader's `EdifactParty.routing`.

## Deliverables
- `edifactEnvelopeSettingsSchema` (all optional, so existing profiles stay valid):
  - `repetitionSeparator`: one character (Q-172).
  - `sender.routing` and `recipient.routing`: UNB S002 0008 and S003 0014, up to 14 characters, on a UNB-only party schema (UNG parties get no routing).
  - `recipientReferenceRef` (S005 0022, a SecretStore reference) and `recipientReferenceQualifier` (S005 0025, up to 2 characters) (Q-199).
  - `processingPriority` (0029, one letter), `acknowledgementRequest` (0031, boolean, written as `1`), `agreementId` (0032, up to 35 characters).
  - `groups.applicationPasswordRef` (UNG 0058, a SecretStore reference) (Q-199).
  - Field comments name the EDIFACT element, as the existing fields do.
- `headerSchema` in the EDIFACT codec gains `passwords?: { recipient?: string; application?: string }`, the resolved values, outside `settings` (Q-199).
- `writeEdifactInterchange`: emits each new element when set, else empty, then omits trailing empties (REQ-GRM-010). The repetition separator is the header's `repetition`, else `settings.repetitionSeparator`, else the version default (`*` for version 4, none before). It goes in UNA position 5 when a UNA is emitted. A repetition separator with syntax version 1 to 3, or one equal to another service character, is `CONFIG_INVALID`. A `...Ref` set without the matching `passwords` value is `CONFIG_INVALID`.
- `edifactHeaderFrom`: carries routing addresses, S005 qualifier, 0029, 0031, 0032 and the UNA repetition separator into the settings, and S005 0022 and UNG 0058 values into `passwords`. Update the `SPEC-Q-173` comments to point at the decision.
- Golden cases in `packages/test-fixtures/edifact/` for an interchange with every optional element set, with and without groups.
- No log line, issue message or error detail carries a password value.

## Acceptance criteria
- [ ] AC1 Every existing envelope profile fixture still validates, and a profile with each new field set validates through `completeEnvelopeSettingsSchema` and `envelopeProfileSettingsSchema` (REQ-ENV-002, REQ-DB-006).
- [ ] AC2 A profile holding a password value under any key containing `password` (for example `recipientPassword`) is refused by the secret-key check; the `...Ref` keys are accepted (REQ-DB-006, Q-199).
- [ ] AC3 `resolveEnvelopeSettings` inherits each new field key by key from tenant default, editype default and partner override (REQ-ENV-005).
- [ ] AC4 Writing with every optional element set emits UNB S002 0008, S003 0014, S005 (0022 from `passwords.recipient`, 0025), 0029, 0031 `1` and 0032, and UNG 0058 from `passwords.application`, in their positions; writing with none set gives the same bytes as before this package (REQ-ENV-002, REQ-GRM-010).
- [ ] AC5 With `repetitionSeparator: "^"` and syntax version 4, a repeated field is joined with `^` and the UNA (when emitted) has `^` in position 5. With syntax version 3 the writer fails with `CONFIG_INVALID`. Without the setting the version default applies as before (REQ-ENV-002, Q-172).
- [ ] AC6 A reference set without its resolved value fails with `CONFIG_INVALID`, and the error message and details hold no password (REQ-DB-006, Q-199).
- [ ] AC7 Round trip: a golden interchange with every optional element set parses, goes through `edifactHeaderFrom` and writes back byte-equal (REQ-GRM-006).
- [ ] AC8 With groups enabled, messages ORDERS, ORDERS, INVOIC, ORDERS give three UNG..UNE groups, each with 0058 when set (REQ-ENV-002, Q-173).
- [ ] AC9 `packages/edi-core` and `packages/domain` keep 90% lines and branches (section 17).

## Test plan
- `packages/domain/test/envelope.test.ts`: schema, secret-key and inheritance cases (AC1 to AC3).
- `packages/edi-core/test/`: writer unit tests (AC4 to AC6, AC8) and golden round trips through the WP-101 harness (AC7).
- Test names carry ids, for example `REQ-ENV-002 Q-173 writes every optional unb element when set`.

## Out of scope
- Resolving the SecretStore references (WP-306 envelope stage, not yet planned).
- Partner profile forms in the console: generated from the Zod schema by WP-509, so no web change here.
- The EDIFACT reader, which already exposes every element (Q-173), and the envelope budget (WP-117).
- X12 envelope settings.

## Size
About 500 to 800 changed lines including golden cases. If it will clearly pass 1,500, deliver the schema and the writer (AC1 to AC6) first, then stop and report.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
