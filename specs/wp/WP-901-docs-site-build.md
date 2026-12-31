# WP-901: User guide skeleton and docs site build
Phase: P9 · Packages: tools/docs-site (new), docs/guide (skeleton and navigation), root package.json (scripts), pnpm-workspace.yaml (catalog entry) · Depends on: WP-001
Requirements: P9 backlog entry 1; section 17 PR gates 5 and 6 (license allowlist, osv-scanner); REQ-SEC-010; REQ-WEB-007; Q-1123 (decision)

## Goal
The user guide has a home: Markdown pages under `docs/guide/`, readable in the repository, and a build
target that renders them into a static site with working navigation and heading anchors. The build
fails on a broken internal link or anchor, so later work packages cannot ship a dead link. Its one new
dependency passes the license and osv gates.

## Inputs
Q-1123 (decision: option (a)); section 17 license allowlist; `tools/repo-checks` license and osv
gates; the existing `docs/` tree (operator runbooks, which stay where they are).

## Deliverables
1. `tools/docs-site`: a private MIT workspace package with `build` (render `docs/guide/**/*.md` to
   static HTML in its `dist/`) and `test` scripts, run by `pnpm verify` through Turborepo.
2. One new dependency, `marked` (MIT, no runtime dependencies), exact pin in the workspace catalog with
   a comment naming this work package. No other new dependency; YAML parsing uses the catalog's `yaml`.
3. Navigation from `docs/guide/nav.yaml`: sections and page order. A page missing from the navigation,
   or a navigation entry without a page, fails the build.
4. Rendering rules: stable heading slugs as anchors; tables; fenced code blocks as escaped
   preformatted text (no highlighter, `mermaid` blocks shown as text); relative `.md` links rewritten to
   the built pages; raw HTML in Markdown escaped, never passed through; no client-side script, no
   external fonts, styles or requests; light and dark from `prefers-color-scheme`; `lang`, a skip link,
   landmarks and one `h1` per page.
5. Link check: every relative link and `#anchor` in the guide resolves to a built page and heading.
   External links are listed, not fetched.
6. A page and anchor index (`dist/index.json`) that WP-910 uses to test console help links.
7. `docs/guide/index.md` and `nav.yaml` with the section headings the later P9 packages fill: concepts,
   getting started, channels, envelopes and acknowledgements, mappings, grammars, promotion and
   onboarding, starter kit, administration (access, sign-in), integration (webhooks, synchronous API,
   MCP server), reference. Placeholder pages say only that the page is planned and name its work
   package.
8. Root script `pnpm docs:build`.

## Acceptance criteria
- [ ] AC1 `pnpm docs:build` on a clean checkout renders every page in `nav.yaml`; two builds of the
  same commit produce byte-identical output (P9 backlog entry 1).
- [ ] AC2 A fixture page with a broken relative link, and one with a missing anchor, each fail the
  build with the file, line and target.
- [ ] AC3 A fixture page holding `<script>`, an `onerror` attribute and a `javascript:` link renders
  them as text or drops the link; the output has no `<script>` element (test over the HTML).
- [ ] AC4 The license gate and osv-scanner pass with `marked` added; no other package enters the
  lockfile (section 17 gates 5 and 6, REQ-SEC-010).
- [ ] AC5 Every built page has `lang`, one `h1`, a skip link and a `main` landmark, and references no
  external URL in `link`, `script` or `img` (test over the HTML; REQ-WEB-007).
- [ ] AC6 `dist/index.json` lists every page path and its heading anchors.

## Test plan
Vitest in `tools/docs-site`: rendering, slugging, escaping, navigation and link-check fixtures,
determinism.

## Out of scope
Guide content beyond the skeleton (WP-903 to WP-909); serving the site from the console (WP-910);
moving the operator runbooks; any hosting outside the repository (Q-1123).

## Frozen contracts
None.

## Size
About 600 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
