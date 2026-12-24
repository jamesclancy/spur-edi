# WP-314m: Holdout format 2: console journeys and accessibility audits
Phase: P5 · Packages: tools/holdout-runner, specs/adr/011-api-validation-and-observability-libraries.md (one table row, only as decision point 3 of CR-037 approves) · Depends on: WP-314l, WP-512, WP-528
Requirements: CR-037 section 10 and decision point 3 (as approved); REQ-WEB-002, REQ-WEB-003, REQ-WEB-004, REQ-WEB-006, REQ-WEB-007; section 14 screens; section 15 role matrix; section 17 "End to end" layer, "Phase gates" (G5: "Holdout set C: 100% critical; accessibility audit has no serious issues")

> **Blocked until CR-037 is approved.** Build to CR-037 as approved. Decision point 3 decides where the browser dependencies live; if it chooses the `apps/web` alternative, this package is re-planned.

## Goal
Set C scenarios test console journeys, not only end states: the runner signs in to the web console as a member of the scenario's tenant with a given role, walks a journey by accessible roles and names, and runs WCAG 2.2 AA audits, with pointer or keyboard input, in light or dark theme.

## Inputs
- CR-037 section 10 (journey items `goto`, `click`, `fill`, `select`, `check`, `uncheck`, `press`, `see`, `notSee`, `audit`; step fields `as`, `input`, `theme`).
- `apps/web/e2e/`: how the journeys sign in through `mock-oauth2-server`, how `stack-run.ts` starts the console against a stack, and the existing `a11y-audit.spec.ts` (rule set, impact levels).
- Section 14 screen paths under `/t/[tenant]`, config item paths, `/trace/[artifactId]`.
- WP-314l: seeded users with memberships per role in the scenario's tenant.
- `@playwright/test` (ADR-001, catalog) and `@axe-core/playwright` (ADR-011, MPL-2.0 unmodified, catalog).

## Deliverables
- A console driver in `src/console/`: starts a headless browser once per run, a fresh context per journey; signs in as the seeded user of the role `as` through the OIDC flow of the local stack; resolves `goto` screens, items (by code, through the scenario's configuration) and traces (by `match`); finds elements by role and accessible name, or label, only (no CSS selectors, no test ids); waits up to 10 seconds per item.
- `input: keyboard`: `click` reaches the element with `Tab` and `Shift+Tab` only and activates it with `Enter` or `Space`; failure to reach it fails the item.
- `theme`: the console's own theme switch, or the user preference it honours.
- `audit`: axe with WCAG 2.2 AA tags on the current page; any `serious` or `critical` violation fails the item with rule ids and counts only.
- The console a journey uses must call the scenario's own API instance (WP-314k), or the journey's actions would put jobs on queues the scenario's worker does not read. For a scenario with `console` steps, the runner starts a console server of its own from the built web app (`next start` on a free loopback port), with `SPUR_API_URL` (read at start by `apps/web/src/server/env.ts`) set to the scenario's API and the stack's OIDC settings, and stops it with the scenario. If the built app turns out not to honour these at start time, the builder raises a question instead of changing `apps/web`.
- Dependencies `@playwright/test` (or `playwright`) and `@axe-core/playwright` added to the runner, and the ADR-011 row extended to `tools/holdout-runner`, only as decision point 3 approves; the license gate passes.
- Gate entry switched on (WP-314f).

## Acceptance criteria
- [ ] AC1 A synthetic set C scenario signs in as `operator`, opens the Errors screen, sees one row for a failed file, retries it with the Retry button, and the file reaches `sent` (section 17 journeys: "retry an error", integration tag).
- [ ] AC2 As `viewer`, `notSee` the Retry button on the same screen passes (REQ-WEB-004).
- [ ] AC3 As `developer`, a journey publishes a mapping from the mapping studio and the next file uses it (section 17 journeys: "publish a mapping").
- [ ] AC4 With `input: keyboard`, the AC1 journey passes; a control that cannot be reached by `Tab` fails with the item number and the role and name it looked for (REQ-WEB-007).
- [ ] AC5 `audit` passes on a page without serious issues and fails, naming rule ids and counts only, on a synthetic page given a known serious violation (REQ-WEB-007).
- [ ] AC6 `theme: dark` audits the page in the dark theme.
- [ ] AC7 No report line holds page text, field values, URLs with ids, or accessibility node details.

## Test plan
- Unit tests for journey resolution and keyboard reachability logic with a fake page.
- Integration tests (integration tag) against `pnpm dev` with the synthetic scenarios.

## Out of scope
- Changing the web console. A console defect found by a journey is reported against its work package.
- Visual comparison or screenshots in reports (the reporting rule forbids page content).

## Size
About 1,200 lines with tests. If it runs over, split `audit`, `input: keyboard` and `theme` (AC4 to AC6) into WP-314p.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
