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
