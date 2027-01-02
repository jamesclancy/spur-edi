# WP-919b: Lead the UN/EDIFACT page with the console flow
Phase: P9 · Packages: docs/guide/grammars (edifact.md, index.md link), tools/docs-site (page tests), apps/web/src/lib/help-links.ts (the import's help anchor) · Depends on: WP-919, WP-918
Requirements: REQ-WEB-011, REQ-GRM-011, REQ-GRM-021, REQ-CL-001, REQ-CL-002; Q-1095; the spec owner's request of 2027-01-02

## Goal
`docs/guide/grammars/edifact.md` mixes the command line path (generate a pack, `spur` commands,
bringing a generated pack into a tenant, local mapping tests) with the console path. The spec owner
asked for a page that is mostly the web flow: in the console, **New grammar**, import a UN/EDIFACT
directory zip in the browser, review, publish, then use the grammar in a partner, channels, a
mapping, a rule and a route, and follow a message. The command line route goes at the bottom, in a
short, clearly titled section that links to reference pages rather than repeating them.

## Inputs
The WP-919 page and its tests (`tools/docs-site/test/grammars.test.ts`,
`tools/docs-site/test/edifact-walkthrough.int.test.ts`); the WP-918 dialog
(`apps/web/src/components/grammars/new-grammar.tsx`, `edifact-import.tsx`, `save-code-lists.tsx`)
and its journey (`apps/web/e2e/journeys/13-edifact-import.spec.ts`); the grammar editor's parse
sample and publish, the mapping studio, its test case dialog and publish; WP-910's help link map
(`apps/web/src/lib/help-links.ts`).

## Deliverables
1. `docs/guide/grammars/edifact.md` rewritten web first: numbered console steps from the download
   to the delivered order; a section on what Spur reads from a download (file names, refusals,
   service files, skipped messages, why nothing is shipped); last, "Doing it by hand from the
   command line" with the importer, the pack lookup, the bundle script and the local mapping test.
2. The console's help link and the grammars index point at the new console step anchor.
3. Page tests for the acceptance criteria below; the WP-919 tests follow the moved headings, with
   their names unchanged (the G8 report cites them).

## Acceptance criteria
- [ ] AC1 The page leads with and mostly covers the console flow, and every step matches what the
  console does: the labels it names are the labels of the dialog, the grammar editor, the mapping
  studio and the navigation (test reads them from the console sources; WP-918 journey checked by
  hand).
- [ ] AC2 The manual route is only a short section at the end: it is the last section, all commands
  are in it, and it holds well under half of the page's text (test).
- [ ] AC3 No content readers need is lost: the file names, refusals, service files, skipped
  messages, the importer options, the lookup order, the bundle commands and the mapping test stay
  on the page, in the reference section or the end section (WP-919 tests plus a section test).
- [ ] AC4 Links, anchors and the nav work: the console help link anchor is the console step's
  heading, inbound links from other guide pages resolve, and the docs link check and guide tests
  pass (test plus `pnpm docs:build`).
- [ ] AC5 Reader wording only: no WP, Q or CR ids, no build notes, no "planned" wording, invented
  data only; the clean-room and accuracy checks pass (test plus the existing scans).

## Test plan
Vitest in `tools/docs-site` over the page's markdown and the console sources; the existing WP-919
walkthrough tests; `pnpm docs:build`; the web help link test.

## Out of scope
Changes to the console, the importer or the bundle script; other guide pages beyond the one link.

## Frozen contracts
None.

## Size
About 400 to 700 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
