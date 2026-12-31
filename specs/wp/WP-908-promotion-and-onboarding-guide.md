# WP-908: Configuration promotion and partner onboarding guide
Phase: P9 · Packages: docs/guide (promotion.md, onboarding.md), tools/docs-site (tests that tie the pages to the CLI usage text, the bundle file list and the onboarding flow's steps) · Depends on: WP-901, WP-903, WP-512, WP-522, WP-522c, WP-537, WP-538, WP-607, WP-719, WP-823, WP-827, WP-828, WP-829
Requirements: REQ-API-012, REQ-WEB-012, REQ-WEB-013, REQ-WEB-014, REQ-PRT-010, REQ-CH-004, REQ-SEC-003; section 16 "Operations" (config promotion); P9 backlog entry 1 ("configuration promotion"); P8 backlog entries 2 and 3

## Goal
A tenant admin can promote configuration from a test environment to production with the console or
the CLI and knows what a bundle carries and what it never carries. An onboarding specialist can set up
the next partner like the last one: clone items, run the guided "new partner from a model partner"
flow, work through the go-live checklist, and archive what is no longer used. The pages are written
against the finished P8 console (WP-828).

## Inputs
Section 16 "Operations"; the bundle archive (`packages/domain/src/config/bundle-archive.ts`,
`BUNDLE_FILES`); `spur config pull | diff | push` (`apps/cli/src/config/command.ts`, `CONFIG_USAGE`);
the Config bundles screen (WP-512); clone (WP-827), the guided flow (WP-828), the go-live checklist
(WP-829), archive and restore (WP-822, WP-823).

## Deliverables
1. `docs/guide/promotion.md`: what a bundle holds (the entity files, draft mappings and test cases,
   WP-537) and never holds (secrets, which stay placeholders and must exist in the target; REQ-SEC-003,
   section 16); `all` versus `selected` scope and when an import may delete (Q-076); export, preview
   diff and diff hash, apply and the import run; the ambiguity check on import (REQ-PRT-010); the
   console path and the CLI path with `SPUR_API_KEY`, exit codes and a test-to-production walkthrough;
   what to do after an import (set secrets, check channels).
2. `docs/guide/onboarding.md`: clone (what is cleared, that secrets are never copied; REQ-WEB-012,
   REQ-CH-004); the guided flow: its steps in order, retry, resume, "archive what this flow created",
   and the secret hand-off from a Developer to an Admin; the go-live checklist items and the screen
   each links to (REQ-WEB-013); archive and restore with the where-used list and "Show archived"
   (REQ-API-012, REQ-WEB-014).
3. Tests in `tools/docs-site`: the CLI usage block in the guide equals `CONFIG_USAGE`; the guide's list
   of bundle files equals `BUNDLE_FILES`; the guided flow's step names in the guide equal the flow's
   step definitions in `apps/web` (read from the source module, no console change).

## Acceptance criteria
- [ ] AC1 The CLI usage in the guide equals `CONFIG_USAGE`, and the bundle file list equals
  `BUNDLE_FILES` (tests).
- [ ] AC2 The guided flow's steps are listed in the flow's fixed order with the flow's own labels
  (test; REQ-WEB-012).
- [ ] AC3 The page states that secrets are never exported, cloned or stored by the flow, and that an
  Admin sets them after import or hand-off (REQ-CH-004, REQ-SEC-003).
- [ ] AC4 The four go-live checklist items are described as the console shows them, each with the
  screen it links to (REQ-WEB-013); the reviewer checks them against WP-829's component.
- [ ] AC5 Examples use invented partner codes and environment names only; `pnpm docs:build` passes its
  link check.

## Test plan
Vitest in `tools/docs-site`; docs link check.

## Out of scope
Changes to bundles, the CLI or the onboarding screens; the starter kit (WP-909); access management
guides (Q-1124).

## Frozen contracts
None.

## Size
About 600 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
