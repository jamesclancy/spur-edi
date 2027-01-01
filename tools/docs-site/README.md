# @spur/docs-site

Builds the user guide in `docs/guide/` into a static site in `tools/docs-site/dist/` with
`pnpm docs:build`. Every page must be listed in `docs/guide/nav.yaml`; a broken link or anchor, a
page missing from the navigation or a navigation entry without a page fails the build.

## Planned pages

A page that is not written yet starts with this front matter and nothing else in it:

```markdown
---
status: planned
---
# Page title

This page is not written yet.
```

The build leaves a planned page out of the site, the navigation and `dist/index.json`; a navigation
section whose pages are all planned is left out too. A link to a planned page from a published page
renders as its text, without a link, so the link check passes and no reader lands on a placeholder.
The page must still exist and be listed in `nav.yaml`. The home page cannot be planned, and any
other front matter is a build problem.

To publish a page, write it and delete the three front matter lines. Links to it become links again
with no other change.

Published pages are for readers: they name no work package, question or change request id, and say
nothing about how the guide is built. `test/planned.test.ts` checks both.

## Clean-room scan

`src/clean-room.ts` scans `docs/guide`, `packages/starter-kit` and the test fixtures of the
EDIFACT directory import and the getting grammars guide (WP-911, ADR-012, Q-1095, Q-1092). It
fails on an X12 `ST` segment or `transactionSetId` other than the invented sample's (`ZZ1`), on a
host name outside RFC 2606 or an IPv4 address outside the RFC 5737 documentation ranges, and on a
release-status phrase. `pnpm verify` runs it through `test/clean-room.test.ts`;
`pnpm --filter @spur/docs-site clean-room` prints the findings. Allowed exceptions are listed in
`clean-room-exceptions.yaml`, each with its text, optionally its file, and a reason; an exception
that matches nothing fails the scan.
