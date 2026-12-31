# WP-1004: Serve the landing page from the console without sign-in, beside /docs
Phase: P10 · Packages: apps/web (serving the built landing page at the public path, `proxy.ts` public path, security headers, one link from the sign-in page), tools/docs-site (copy step into the console build only; one link from the guide home) · Depends on: WP-1001, WP-1003, WP-910, WP-901, WP-534, WP-535
Requirements: REQ-WEB-018, REQ-WEB-002, REQ-WEB-007, REQ-WEB-019, REQ-WEB-020; Q-1123; Q-1160, Q-1161, Q-1162 (decided 2026-12-31)

## Goal
A signed-out visitor opens the landing page from the console in any deployment, offline included,
next to the guide served under `/docs`. It loads with the console's security headers, runs no
script, holds no tenant data, plays its short silent clips only when the visitor starts them, and its get-started links open the guide the same console serves.

## Inputs
Q-1160 (decision: path `/welcome`, one link from the sign-in page and one from the guide home; `/` and
sign-in unchanged); Q-1161 (decision: WebM clips, no autoplay, poster under reduced motion); WP-910's serving of `/docs` (copy step, public path, headers), reused rather than
duplicated; WP-1001's `dist-landing/` output; `apps/web/src/proxy.ts` and
`apps/web/src/server/security-headers.ts`.

## Deliverables
1. The console build copies `tools/docs-site/dist-landing/` into the console's static assets at the
   public path (`/welcome`, marked `// SPEC-Q-1160`), with the same mechanism WP-910 uses for `/docs`.
2. `proxy.ts` lets the path through without a session, like `/docs`; nothing under `/t/[tenant]`,
   `/` or `/invite` changes. The response carries the console's security headers; the page needs no
   script, nonce or inline style the policy refuses. WebM clips are served from the same origin with
   `content-type: video/webm` and byte-range support (`Accept-Ranges`, `206` answers), which browsers
   need to seek. The console's policy has no `media-src`, so `default-src 'self'` covers them and the
   policy is not changed.
3. One link to the landing page on the sign-in page and one on the guide home (`docs/guide/index.md`),
   each with an accessible name.
4. Playwright tests on the mock runner: signed out, the landing page loads, sets the security headers,
   runs no script and requests nothing outside the console's origin; each get-started link opens its
   guide page and anchor under `/docs`; axe in light and dark; keyboard path from the skip link through
   every link and clip control; clips start only on request and play muted; with reduced motion
   emulated, posters show instead of clips.

## Acceptance criteria
- [ ] AC1 Build: the console build includes the landing page; `pnpm landing:build`, `pnpm docs:build`
  and the web build pass from a clean checkout in that order (Turborepo dependency).
- [ ] AC2 Signed out, `/welcome` answers 200 with the page, the console's security headers and no
  `Set-Cookie`; `/` and `/t/...` still send a signed-out visitor to sign-in (e2e and header tests;
  REQ-WEB-002, Q-1160).
- [ ] AC3 Link check: each get-started link and each guide link on the page opens a guide page under
  `/docs` that answers 200 with its anchor present (e2e over every link in the built page); the
  sign-in and guide-home links reach the landing page (REQ-WEB-019).
- [ ] AC4 No third party: the page loads with every request to the console's own origin, no script
  executes (CSP violation listener and `page.on('request')` checks), and no cookie is set
  (REQ-WEB-018).
- [ ] AC5 Accessibility: axe finds no WCAG 2.2 AA violation (`wcag2a`, `wcag2aa`, `wcag21aa`,
  `wcag22aa`) in light or dark. Every link and clip control is reachable by keyboard with visible
  focus, and the skip link works. No clip plays or loads its video bytes until started (no `autoplay`,
  `preload="none"`), and every clip is muted. With `prefers-reduced-motion: reduce` emulated, each
  clip's poster and text alternative show and no `video` is visible (REQ-WEB-007, Q-1161).
- [ ] AC6 Size budget: in each theme, the bytes transferred on page load (HTML, CSS, stills and
  posters, measured in the e2e test) stay within 2 MB, with no clip bytes loaded. Starting every clip
  transfers under 5 MB of clips in total, with each clip under 1.5 MB (Q-1162).
- [ ] AC7 Screenshots and clips: every image, poster and clip the served page loads is listed in the
  WP-1002 manifest with a matching hash (e2e compares the served bytes); clips answer
  `content-type: video/webm` and range requests (header test).
- [ ] AC8 No unbacked claim: the served page is byte-identical to `dist-landing/index.html`, so the
  WP-1001 wording check and WP-1003 claims register cover what visitors see; the sign-in and guide-home
  link texts hold no release wording (Q-1092).

## Test plan
Vitest unit test for the proxy's public paths and headers; Playwright tests on the mock runner for
loading, headers, requests, links, axe and keyboard.

## Out of scope
Changing `/`, sign-in behaviour or any tenant screen; landing content (WP-1003); hosting outside the
console (Q-1123); analytics, cookies or consent banners.

## Frozen contracts
None. `apps/api/schema.graphql` is not touched.

## Size
About 400 to 800 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
