# WP-828: Guided "New partner from a model partner" flow
Phase: P8 · Packages: apps/web (onboarding flow under `/config/partners/new-from`, step runner, local progress store) · Depends on: WP-827, WP-823, WP-502b, WP-504c
Requirements: REQ-WEB-012, REQ-CH-004, REQ-PRT-010, REQ-API-012, REQ-WEB-004, REQ-WEB-007; Q-968; P8 backlog entry 2

## Goal
A Developer or Admin picks an existing partner as the model and gets a step-by-step flow that creates
the new partner, identifiers, envelope profile, channels, route legs and translation rules with the
existing mutations, in a fixed order, showing each result. A failed step can be retried; the flow can be
resumed later or its created items archived. A Developer's flow ends with a list of channel secrets for
an Admin to set.

## Inputs
Q-968 as answered; WP-827's copy module; `upsertPartner`, `upsertEnvelopeProfile`, `upsertChannel`,
`upsertRoute`, `upsertTranslationRule`, `resolveTranslation`; archive (WP-822, WP-823).

## Deliverables
1. Discovery from the model: its envelope profile, the channels and legs of routes that name it, the
   rules that name it or its groups.
2. A review page with every field that must change, grouped by item.
3. A step runner: fixed order (partner, identifiers, profile, channels, routes or legs, rules), one
   mutation per step, results and `UserError`s shown per step; progress kept in local storage keyed by
   user and tenant, holding ids and non-secret inputs only.
4. Resume and "archive what this flow created" actions.
5. Hand-off list: channels needing secrets, with links an Admin can open.
6. A final "which rule fires" check through `resolveTranslation` for the new partner.

## Acceptance criteria
- [ ] AC1 From the seeded demo partner, the flow creates a working copy whose `resolveTranslation` picks
  the copied rule for the new partner (REQ-PRT-010).
- [ ] AC2 A failure injected at the channel step leaves the partner and profile created, shows the error,
  and Retry continues from that step without duplicating earlier items.
- [ ] AC3 Reloading the page resumes at the failed step; "archive what this flow created" archives every
  created item and clears the progress.
- [ ] AC4 Local storage never holds a secret or a write-only field (test over the stored value).
- [ ] AC5 Run as a Developer, the flow ends with the secret hand-off list and never calls
  `setChannelSecret` (REQ-CH-004).
- [ ] AC6 Hidden for Viewers and Operators (REQ-WEB-004); Playwright journey on the local stack with axe
  finding no serious issue (REQ-WEB-007).

## Test plan
Step runner unit tests with mocked mutations and failure injection; one Playwright journey.

## Out of scope
Stored templates and an atomic server-side create (Q-968); the go-live checklist (WP-829).

## Frozen contracts
None.

## Size
About 1,200 to 1,500 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
