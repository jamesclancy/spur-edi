# WP-827: Clone partners, channels and routes in the console
Phase: P8 · Packages: apps/web (config screens, a shared copy module under `lib/config`) · Depends on: WP-509, WP-515, WP-530
Requirements: REQ-WEB-012, REQ-CH-004, REQ-WEB-004, REQ-WEB-007, REQ-WEB-009; Q-968; P8 backlog entry 2

## Goal
Partners, channels and routes have a "Clone" action that opens the create form filled from the source,
with the fields that must differ cleared, and never copies secrets. The copy logic is a pure module
that WP-828 reuses.

## Inputs
Q-968 as answered; the schema-driven channel forms (REQ-WEB-009); `upsertPartner` (with
`identifiers`), `upsertEnvelopeProfile`, `upsertChannel`, `upsertRoute`.

## Deliverables
1. `copyPartner`, `copyChannel`, `copyRoute` pure functions: clear code, name, partner identifiers,
   channel host, user and paths where the settings schema marks them, secret fields (write-only fields
   from the JSON Schema) always; keep the rest.
2. Clone actions on the three item screens, opening the create form with the copy.
3. A route clone keeps its legs pointing at the same channels, which the user may change.

## Acceptance criteria
- [ ] AC1 Cloning a channel opens a create form with the source's settings except code, name, host,
  user, paths and every write-only field, which are empty (REQ-WEB-012, REQ-CH-004).
- [ ] AC2 Saving a cloned partner creates a new partner; the source is unchanged.
- [ ] AC3 A cloned route's legs name the same channels and partners as the source until edited.
- [ ] AC4 The copy functions are property-tested: for any settings object, no write-only field survives.
- [ ] AC5 Clone is hidden for Viewers and Operators (REQ-WEB-004); axe finds no serious issue on the
  filled forms (REQ-WEB-007).

## Test plan
Unit and property tests of the copy module; component tests; one Playwright clone of a channel.

## Out of scope
The guided flow (WP-828); cloning rules, mappings or grammars.

## Frozen contracts
None.

## Size
About 700 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
