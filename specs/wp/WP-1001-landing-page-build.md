# WP-1001: Landing page build: page template, image and clip assets, link check and budgets
Phase: P10 · Packages: tools/docs-site (landing build, image asset support, checks), docs/landing (skeleton source, nav-free), apps/web/e2e (one static axe and keyboard check over the built page), root package.json (scripts) · Depends on: WP-901, WP-903
Requirements: REQ-WEB-018, REQ-WEB-019 (structure only), REQ-WEB-020 (asset rules), REQ-WEB-021 (forbidden wording), REQ-WEB-007; section 17 PR gates 5 and 6; Q-1092; Q-1123; Q-1160, Q-1161, Q-1162 (decided 2026-12-31)

## Goal
`pnpm landing:build` renders one static landing page from sources in `docs/landing/`, with the same
tool, rendering rules and single Markdown dependency as the user guide (WP-901, `marked`). The page
has five fixed parts in order: use cases, who can use it, feature tour, how it works and get started.
It can show committed images, short silent video clips and one committed SVG diagram, which the guide
build cannot today. The
build fails on a link that the guide's page and anchor index does not hold, on an image or diagram
problem, on a budget overrun and on forbidden release wording, so later packages cannot ship a page
that breaks those rules. This package ships placeholder content only; WP-1003 writes the page.

## Inputs
WP-901's renderer, slugger, layout and stylesheet (`tools/docs-site/src`), and its `dist/index.json`
(pages and anchors); WP-903's build wiring; Q-1123 (static, served by the console, no script);
Q-1160 (decision: served at `/welcome`, sibling of `/docs`); Q-1161 (decision: stills plus short
silent WebM clips, no autoplay, poster under reduced motion); Q-1162 (decision: the budget numbers;
the clip budget is the planner's proposal pending confirmation).

## Deliverables
1. A landing source format in `docs/landing/`: `landing.yaml` (page title, summary, and the five
   parts in fixed order, each a list of blocks: Markdown text, an image reference with required alt
   text and an optional caption, a clip reference with a required poster, caption and text
   alternative (the steps it shows), or the diagram reference), plus Markdown fragments it names.
   Validated with Zod (AGENTS.md); an unknown key, a missing part, a part out of order, an image
   without alt text, or a clip without a poster, caption or text alternative fails the build with the
   file and key.
2. A landing template in `tools/docs-site`, separate from the guide layout: `lang`, a skip link,
   `header`, `main` and `footer` landmarks, one `h1`, one `h2` per part with a stable anchor, a short
   in-page table of contents, and light and dark themes from `prefers-color-scheme`. It reuses the
   guide's stylesheet rules where they fit and adds landing rules in the same file or a second local
   stylesheet. No client-side script, no inline event handler, no external font, style, image or
   request of any kind. Markdown fragments render through the guide's renderer, so raw HTML stays
   escaped (WP-901 AC3).
3. Image assets: PNG and SVG files under `docs/landing/assets/` are copied into the output only when
   the page references them; an unreferenced asset or a missing one fails the build. A theme pair
   (light and dark) renders as a `picture` element whose dark source uses
   `media="(prefers-color-scheme: dark)"`, with `width`, `height`, `alt` and `loading="lazy"` below
   the first part. SVGs are inlined or referenced only after a check that they hold no `script`,
   `foreignObject`, event attribute, external reference (`href` or `xlink:href` outside `#`) or
   `style` element importing anything; the diagram needs a `title` and `desc`.
4. Clips (Q-1161 decision): WebM files under `docs/landing/assets/` are copied only when referenced,
   like images. A clip renders as a `figure` holding a `video` element with `controls`, `muted`,
   `playsinline`, `preload="none"`, `width`, `height` and `poster` (its PNG still). It never has
   `autoplay` or `loop`. The `video` element holds a fallback link to the file. The figure also holds
   a visible `figcaption` and the text alternative, which `aria-describedby` ties to the `video`. One
   clip copy serves both themes. A CSS rule under `@media (prefers-reduced-motion: reduce)` hides the
   `video` and shows the poster as an `img` with the text alternative as its description, so no script
   is needed. The build reads each WebM's EBML header and fails on a file that is not WebM, has an
   audio track, uses a codec other than VP8 or VP9, or runs longer than the clip limit.
5. Link rules: links into the guide are written as guide source paths (`getting-started.md#anchor`)
   and rewritten to the guide's built page under the sibling `/docs` path (relative, so it works in
   any deployment); each must exist in `dist/index.json` with its anchor. In-page `#anchor` links must
   match a heading. External links are listed, not fetched, and none may load a resource.
6. Budgets (Q-1162 decision, one constant marked `// SPEC-Q-1162`):
   - HTML under 60 KB, CSS under 20 KB.
   - Each still image under 300 KB; stills that one theme loads (clip posters included) under 2 MB in
     total; at most 12 stills per theme.
   - Clips, counted apart from the stills and the same for both themes: at most 4 clips, each under
     1.5 MB and 20 seconds, and under 5 MB in total. The clip numbers are the planner's proposal,
     pending the spec owner's confirmation.
   - The build reports each file's size (and each clip's duration) and fails on an overrun with the
     file and the value.
7. A wording check over the landing sources and output: fails on release-status phrases Q-1092
   forbids ("production-ready", "production ready", "released", "v1.0", "generally available",
   "GA") and on host names outside RFC 2606 and addresses outside the documentation ranges, with
   allowed exceptions in one file with a reason each (it may reuse the WP-911 scan if merged; it must
   not depend on it).
8. Output to `tools/docs-site/dist-landing/` (`index.html`, stylesheet, copied assets), separate from
   the guide's `dist/`, plus `dist-landing/manifest.json` listing each output file, its size and its
   SHA-256. Two builds of the same commit are byte-identical.
9. Root script `pnpm landing:build` (runs after `pnpm docs:build`, since it reads the guide index);
   Turborepo task wired so `pnpm verify` builds and tests it.
10. One Playwright check in `apps/web/e2e` (mock runner, no stack): serves `dist-landing/` from a
   local static server, runs axe with the WCAG 2.2 AA rule tags in light and dark colour schemes, and
   tabs through the page checking every link and clip control is reachable with visible focus and the
   skip link works. With reduced motion emulated, no `video` is visible and each clip's poster is.
11. Placeholder `docs/landing/landing.yaml` with the five parts, each saying only that its content
    comes in WP-1003, and the get-started part already linking the three guide pages that exist
    (getting started, starter kit, guide home).

## Acceptance criteria
- [ ] AC1 `pnpm landing:build` on a clean checkout (after `pnpm docs:build`) writes `dist-landing/`;
  two builds produce byte-identical output and manifest (REQ-WEB-018).
- [ ] AC2 Link check: fixtures with a guide link to a missing page, a missing anchor, and an in-page
  anchor without a heading each fail the build with the file, key and target; the placeholder's three
  get-started links pass against `dist/index.json` (REQ-WEB-019).
- [ ] AC3 Structure: a missing part, parts out of order, an image without alt text, and an unknown
  key each fail with the file and key; the built page has `lang`, one `h1`, one `h2` per part, a skip
  link and `header`, `main` and `footer` landmarks (test over the HTML; REQ-WEB-007).
- [ ] AC4 No third party: the output has no `script` element, no `on*` attribute, no `javascript:`
  URL, and no `link`, `img`, `source`, `style` `@import`, `url()` or SVG reference to any URL with a
  scheme or host; an SVG fixture holding `script`, `foreignObject`, an `onload` attribute or an
  external `href` fails the build (test; REQ-WEB-018). No `video` or `source` points outside the
  page's own assets.
- [ ] AC5 Accessibility: the Playwright check finds no axe violation tagged `wcag2a`, `wcag2aa`,
  `wcag21aa` or `wcag22aa` in light or dark scheme, every link and clip control is reached by Tab
  with a visible focus indicator, and the skip link moves focus to `main`. With
  `prefers-reduced-motion: reduce` emulated, each clip's poster shows and no `video` is visible
  (REQ-WEB-007, Q-1161).
- [ ] AC6 Size budget: fixtures over each limit in deliverable 6 fail with the file and its size or
  duration. That covers a still over 300 KB, stills over 2 MB or 12 per theme, a fifth clip, a clip
  over 1.5 MB or 20 seconds, and clips over 5 MB. The placeholder build passes and prints the totals
  per theme (Q-1162).
- [ ] AC7 Image rules: an unreferenced asset, a missing asset, and a theme pair with only one side
  each fail the build; a referenced pair renders as `picture` with the dark `media` query, `width`,
  `height` and `alt` (REQ-WEB-020).
- [ ] AC10 Clip rules: a clip renders with `controls`, `muted`, `playsinline`, `preload="none"`,
  `poster`, a `figcaption` and a text alternative tied by `aria-describedby`, and never with
  `autoplay` or `loop` (test over the HTML). Each of these fixtures fails the build: a clip with an
  audio track, a non-WebM file, a WebM in a codec other than VP8 or VP9, a clip without a poster, and a clip
  without a text alternative (Q-1161).
- [ ] AC8 No unbacked claim: fixtures holding each forbidden phrase of deliverable 7 and a non-RFC
  2606 host fail with file and line; the exceptions file is honoured (Q-1092, REQ-WEB-021).
- [ ] AC9 The license gate and osv-scanner pass; no package enters the lockfile (section 17 gates 5
  and 6). The guide build's output is byte-identical to before this package (WP-901 AC1 unchanged).

## Test plan
Vitest in `tools/docs-site`: source validation, rendering, link check, SVG, image, clip (small WebM
fixtures with and without an audio track), budget and wording fixtures, determinism, guide output
unchanged. One Playwright spec in `apps/web/e2e` for axe and
keyboard over the built static page.

## Out of scope
Landing page content (WP-1003); screenshots and their script (WP-1002); serving the page from the
console (WP-1004); a site generator or framework; client-side script of any kind, including a
custom video player; transcoding or trimming clips (Q-1161); analytics or any tracker; changes to the guide's pages, navigation or `index.json` format.

## Frozen contracts
None.

## Size
About 1,300 to 1,900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
