# Q-1162: The landing page's size budget

- Raised by: Planner (P10), 2026-12-31
- Spec: REQ-WEB-018 (new, P10); spec owner's P10 request of 2026-12-31 (acceptance criteria must
  include a size budget)
- Status: open

## Question

Every P10 work package must test a size budget, but no number was given. What are the limits?

## Facts

- The page is static HTML and CSS with no script, no fonts and no third-party requests (REQ-WEB-018).
- The guide's built pages share one small stylesheet (WP-901).
- A PNG screenshot of a console screen at 1280 by 800 is typically 80 to 250 KB, depending on
  content; dark-theme images are often smaller.
- The feature tour covers about seven features (routes, mappings and the visual mapper, grammars,
  tracking and search, acknowledgements, the MCP server) in two themes.

## Options

- **(a) HTML under 60 KB, CSS under 20 KB, each image under 300 KB, everything the page loads in one
  theme under 2 MB, at most 12 images per theme.** Measured on the built output by a test; a theme's
  images are those its `prefers-color-scheme` media query loads.
- **(b) Tighter: everything under 1 MB per theme.** Needs fewer or smaller screenshots, or a new
  image codec dependency.
- **(c) Looser: only a per-image cap.**

## Reading taken

Option (a). WP-1001 enforces the numbers in the build and fails with the file and its size; the
numbers live in one constant marked `// SPEC-Q-1162`.

## Decision needed

Before WP-1001 is built.
