# WP-509b: Generated forms leave out an empty optional list
Phase: P5 · Packages: packages/ui (src/json-schema.ts, test/schema-form.test.tsx), apps/web (test/config-screens.test.tsx only) · Depends on: WP-318, WP-509
Requirements: REQ-WEB-009, REQ-ENV-005; Q-440 (decided: option 2), Q-345 (decided: option 1), Q-335 point 4; CR-030 decision 2; Q-500 (conservative reading)

## Goal
The console's generated settings form (`SchemaForm`, WP-509) stops sending an optional list the user left
without rows as `[]`. It leaves the key out, the same way Q-345 made it leave out an optional record with no
rows. After this package, saving an envelope profile without touching `overridableFields` sends no
`overridableFields` key, so a partner profile saved from the console inherits the list from the editype or
tenant default instead of replacing it with an empty one (REQ-ENV-005, Q-335 point 4). This must land before
WP-321 starts reading the field (Q-440 decision).

## Inputs
- Q-440 and its decision: the follow-up extends the Q-345 rule from records to lists, in `packages/ui`.
- Q-345 and its decision: `fromFormValue` in `packages/ui/src/json-schema.ts` leaves out an optional record
  without rows (`// SPEC-Q-345`, the `case 'object'` branch, `isEmptyRecord`); a required record still gives
  `{}`. Test `REQ-WEB-009 Q-345 an optional record without rows is left out, a required one is kept` in
  `packages/ui/test/schema-form.test.tsx`.
- `fromFormValue`, `case 'array'`: turns rows into a list and drops rows whose value converts to `undefined`
  (blank inputs). It returns `[]` when no row is left. `toFormValue`, `case 'array'`, shows a stored `[]` and
  an absent list the same way, as no rows.
- WP-318 (PR #271): the optional `overridableFields: string[]` on the X12 and EDIFACT envelope settings, and in
  `apps/web/test/config-screens.test.tsx` three expectations marked `SPEC-Q-440`:
  `REQ-WEB-009 an existing envelope profile is edited through upsertEnvelopeProfile`,
  `REQ-WEB-009 a new envelope profile is added for a missing editype and shows after the refresh`, and
  `REQ-WEB-009 Q-345 saving an untouched envelope profile sends no overrideHook (SPEC-Q-440)`. They now expect
  `overridableFields: []`. WP-318 AC10 asks that an untouched form send none of the new keys.
- Other optional lists in generated forms that the rule also reaches (Q-440 option 2): smtp `cc`
  (`min(1)`), http-out `successCodes` (`min(1)`, absent means 2xx), http-in `allowedContentTypes` (empty or
  absent both accept any type, per its schema comment). Route `inbound` and `outbound` and code list `columns`
  are required lists and are not affected.

## Deliverables
1. **`fromFormValue` (SPEC-Q-440).** In the `case 'object'` branch, an optional property whose schema kind is
   `array` and whose converted value is an empty list is left out, next to the Q-345 record rule and marked
   `// SPEC-Q-440`. "Empty" is judged after blank rows are dropped, as Q-345 judges records after rows with an
   empty key are dropped. A required list still gives `[]`. Lists of primitives and lists of objects are
   treated alike. No other branch changes.
2. **`packages/ui` tests** for the criteria below, next to the Q-345 test.
3. **`apps/web` tests.** The three `SPEC-Q-440` expectations listed in Inputs expect no `overridableFields` key,
   matching WP-318 AC10. Their `SPEC-Q-440` comments say the key is left out under Q-440's decision. No
   `apps/web` source changes.
4. **No `SchemaForm` UI change.** The form gets no new control to tell "not set" from "empty" for lists
   (Q-440 option 3 was not chosen).

## Acceptance criteria
- [ ] AC1 `fromFormValue` on an object schema with an optional primitive list and no rows for it returns an
  object without that key; the same when every row is blank (REQ-WEB-009, Q-440).
- [ ] AC2 An optional list with at least one non-blank row is kept, in row order, with blank rows dropped
  (for example rows `'ISA06'`, `''`, `'GS02'` give `['ISA06', 'GS02']`) (REQ-WEB-009).
- [ ] AC3 A required list with no rows still gives `[]` (REQ-WEB-009, Q-440).
- [ ] AC4 An optional list of objects with no rows is left out, and one with a row is kept (REQ-WEB-009).
- [ ] AC5 Clearing to an empty list is not possible through the form, and a test states it: a stored
  `overridableFields: []` loaded with `toFormValue` and saved unchanged with `fromFormValue` gives no
  `overridableFields` key. The form cannot tell an absent list from an empty one, the same limit Q-345 accepted
  for records, and Q-440 did not choose option 3, which would add that control. To stop a partner inheriting a
  list, edit the lower layer or write the layer through the API (SPEC-Q-500).
- [ ] AC6 Record behaviour is unchanged: the existing test
  `REQ-WEB-009 Q-345 an optional record without rows is left out, a required one is kept` and the other
  `schema-form.test.tsx` tests pass unchanged (Q-345).
- [ ] AC7 Through the rendered form: saving the WP-509 test settings schema without touching an optional list
  submits no key for it; adding a row submits the list (REQ-WEB-009).
- [ ] AC8 `apps/web`: saving an existing X12 envelope profile, a new EDIFACT profile and an untouched X12
  profile sends settings with no `overridableFields` key, as WP-318 AC10 asks. The three `SPEC-Q-440`
  expectations are updated and the rest of `config-screens.test.tsx` passes unchanged (REQ-WEB-009,
  REQ-ENV-005, Q-440).
- [ ] AC9 `apps/web`: saving an untouched http-out channel whose stored settings have no `successCodes` sends
  no `successCodes` key (REQ-WEB-009, Q-440 option 2).

## Test plan
- `packages/ui/test/schema-form.test.tsx`: unit tests on `fromFormValue` and `toFormValue` for AC1 to AC5, and
  a rendered-form test for AC7. AC6 is the existing suite.
- `apps/web/test/config-screens.test.tsx`: the three updated expectations (AC8) and one channel test (AC9).
- Test names carry the ids, for example
  `REQ-WEB-009 Q-440 an optional list without rows is left out, a required one is kept`.
- `pnpm verify:affected` covers `packages/ui` and its dependants (`apps/web`).

## Out of scope
- A form control to tell "not set" from "empty" for lists or records (Q-440 option 3, Q-345 option 3).
- Keeping a stored `[]` when an unchanged list is saved (see Q-500).
- Any change to `packages/domain`, `packages/channels`, the engine, `apps/web` source, the emitted form schemas,
  or any frozen contract. The domain still accepts `overridableFields: []` written through the API.
- The JSON-text fields (`kind` `json`), such as `route.settings`; they send what the user types.
- WP-321 and any engine use of `overridableFields`.

## Size
About 80 to 160 changed lines, mostly tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
