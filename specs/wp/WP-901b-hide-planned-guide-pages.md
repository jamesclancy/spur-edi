# WP-901b: Hide planned guide pages and build notes
Phase: P9 · Packages: tools/docs-site, docs/guide · Depends on: WP-901
Requirements: the spec owner's request of 2026-12-31 that the user guide stop showing build notes,
unfinished pages and work package ids to readers; WP-901 deliverables 3 to 7

## Goal
Readers of the published guide see only finished pages. A page that is not written yet carries one
explicit marker, and the build leaves it out of the site, the navigation and `dist/index.json`. Links
to it from published pages render as plain text, so nobody lands on a placeholder and the link check
still passes. The home page no longer talks about how the guide is built, and no published page
names a work package, question or change request id.

## Inputs
WP-901 (`tools/docs-site`, `docs/guide/nav.yaml`); the spec owner's request of 2026-12-31.

## Deliverables
1. A planned marker: front matter `status: planned` at the top of a guide page, documented in
   `tools/docs-site/README.md`. A builder publishes the page by deleting the front matter block.
   Any other front matter is a build problem.
2. The build leaves planned pages out of the output files, the navigation (a section whose pages are
   all planned is left out too) and `dist/index.json`. A link from a published page to a planned
   page renders its text without a link; the link check accepts it. The CLI reports how many
   planned pages it left out.
3. Every unwritten page in `docs/guide` carries the marker; the "This page is planned. WP-9xx writes
   it." sentences are replaced with neutral text.
4. `docs/guide/index.md` keeps its audience sentence and drops the build-note sentences (Markdown
   source, `pnpm docs:build`, runbooks location, planned pages naming work packages).
5. Published pages name no work package, question or change request id; the three question ids in
   published pages today are removed from the text.

## Acceptance criteria
- [ ] AC1 A planned fixture page is absent from the output files, every page's navigation and
  `index.json`.
- [ ] AC2 A link to a planned page renders as its text with no `<a>`, and the build has no problem.
- [ ] AC3 Removing the marker publishes the page: it is in the output, the navigation and the index,
  and links to it render as links.
- [ ] AC4 No published page of the real guide mentions `WP-\d{3,4}`, `Q-\d+` or `CR-\d+` in its
  HTML (empty allowlist).
- [ ] AC5 The real home page has the audience sentence and none of the build-note sentences.
- [ ] AC6 Every page of the real guide either carries the marker or is published; no page says
  "This page is planned".

## Test plan
Vitest in `tools/docs-site`: a `planned` fixture guide (home linking a planned page, a section with
only planned pages, one published page), the same fixture with the marker removed in a temp copy,
and checks over the real guide's build.

## Out of scope
Writing any planned page (WP-909, WP-912, WP-913, WP-914, WP-919); console serving (WP-910); changes
to `nav.yaml` order or sections.

## Size
About 300 to 450 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
