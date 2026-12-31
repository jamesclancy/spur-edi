# Q-1162: The landing page's size budget

- Raised by: Planner (P10), 2026-12-31
- Spec: REQ-WEB-018 (new, P10); spec owner's P10 request of 2026-12-31 (acceptance criteria must
  include a size budget)
- Status: answered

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

## Decision

Decided by the spec owner on 2026-12-31.

Accepted option (a) for HTML, CSS and stills: HTML under 60 KB, CSS under 20 KB, each still image
under 300 KB, and everything one theme loads under 2 MB. At most 12 still images per theme, clip
posters included. The build fails over budget.

The original budget did not cover clips, which Q-1161's decision added. The clip budget below was the
planner's proposal and was **confirmed by the spec owner** on 2026-12-31:
- at most 4 clips;
- each clip under 1.5 MB and under 20 seconds;
- under 5 MB of clips per theme in total.

Each clip is a single copy that serves both themes, so the clip total is the same for light and dark.
Clip bytes are counted separately from the 2 MB stills budget. The budget constant is marked
`// SPEC-Q-1162` as a pointer to this decision.
