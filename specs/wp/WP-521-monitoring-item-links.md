# WP-521: Monitoring links to per-item config paths
Phase: P5 · Packages: apps/web (`lib/error-links.ts`, `lib/palette.ts`, the monitoring queries and their tests) · Depends on: WP-507, WP-519, WP-520
Requirements: REQ-WEB-004, REQ-WEB-007, REQ-WEB-010; section 8 `MAPPING_*` error details (as amended by PR #56); section 14 per-item paths; CR-020; Q-139, Q-140, Q-143 (decided)

## Goal
The command palette and the Errors screen, which WP-507 delivers (open PR #41), link to config items by the section 14 per-item paths through the WP-520 helper. The palette jumps straight to `/config/partners/[id]`, `/config/channels/[id]`, `/config/routes/[id]`, `/config/translations/[id]`, `/config/code-lists/[id]`, `/config/grammars/[id]` or `/config/mappings/[id]`. The Errors screen's "open mapping" link goes to `/config/mappings/[mappingId]?version=<n>`, keeping the WP-507 and WP-511 `line` parameter. If PR #41 already adopted these paths before it merged, this package only replaces any local path code with the WP-520 helper and adds the missing tests.

## Inputs
- Section 14 per-item paths paragraph and section 8 `MAPPING_*` details (`{ mappingId, versionId, line, column }`, Q-139), on the `docs-question-decisions` branch (PR #56).
- WP-507 as merged: `apps/web/src/lib/palette.ts` (`SPEC-Q-140`), `lib/error-links.ts` (`SPEC-Q-139`), `lib/monitoring-queries.ts`.
- WP-520: `configItemHref`, `mappingVersionHref`. WP-519: `MappingVersion.mapping`.
- WP-511 AC9: the studio reads `?line=<n>`.

## Deliverables
- Palette: every config item result uses `configItemHref`. Remove the `SPEC-Q-140` comment, or point it at the decision.
- Errors: "open mapping" uses the error artifact's `mappingVersion { version mapping { id } }` for `mappingVersionHref`, adding `&line=<n>` when `details.line` is present. When the artifact has no mapping version, it falls back to `details.mappingId` without `version`. The `SPEC-Q-139` comment is updated to the decided detail keys.
- The monitoring query fragments ask for the fields above.

## Acceptance criteria
- [ ] AC1 Choosing a partner, channel, route, translation rule, code list, grammar or mapping in the palette navigates to that item's per-item path (REQ-WEB-010, Q-140).
- [ ] AC2 A `MAPPING_ERROR` whose artifact has mapping version 3 of mapping `m1` and `details.line` 12 links to `/t/<slug>/config/mappings/m1?version=3&line=12`. Without a mapping version the link is `/t/<slug>/config/mappings/m1?line=12` (CR-020, Q-139).
- [ ] AC3 A Viewer sees the palette's config results, since config screens open for every role (REQ-WEB-004, Q-151). The "open mapping" link carries no role check of its own; the Errors screen it sits on keeps its section 14 minimum role of Operator (Q-222, decided 2026-12-22).
- [ ] AC4 The palette and Errors screen still pass axe with no serious or critical violations in both themes (REQ-WEB-007).

## Test plan
- Vitest unit tests in `apps/web/test/monitoring-lib.test.ts` for the links (AC1, AC2), component tests for the role check (AC3).
- Playwright against `pnpm api:mock` for the palette jump (AC1) and axe (AC4).
- Test names carry ids, for example `REQ-WEB-010 Q-140 palette opens a partner at its item path`.

## Out of scope
- Navigation and trace links (WP-520). The studio's handling of `version` and `line` (WP-511).
- Filling `details` on `MAPPING_*` errors in the API (the engine and WP-504).

## Size
About 150 to 300 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
