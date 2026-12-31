# WP-1003: Landing page content: use cases, who can use it, feature tour, how it works, get started
Phase: P10 · Packages: docs/landing (landing.yaml, fragments, the how-it-works diagram SVG, claims register), tools/docs-site (tests that tie the page to the role rules, the guide index and the claims register) · Depends on: WP-1001, WP-1002, WP-901, WP-903, WP-904, WP-905, WP-906, WP-907, WP-908, WP-909, WP-912, WP-913, WP-914, WP-919
Requirements: REQ-WEB-019, REQ-WEB-021, REQ-WEB-018, REQ-WEB-020, REQ-WEB-007; section 2; section 15 role matrix; Q-1092; Q-1095; Q-1161, Q-1162, Q-1163 (decided 2026-12-31); ADR-012

## Goal
A person evaluating Spur reads one page and learns what it is for, who uses it and how, what its main
features look like, how the parts fit together, and where to start. Every statement on the page is
backed by code, a test or a finished guide page, listed in a claims register, and every example uses
invented partners and data.

## Inputs
The finished P9 guide (concepts, getting started, channels, envelopes and acknowledgements, mapping
cookbook and visual mapper, grammars, promotion and onboarding, starter kit, access, webhooks and the
synchronous API, MCP server); the section 15 role matrix and the console's role rules (the test
WP-912 added ties them together); WP-1001's source format and checks; WP-1002's shots, clips, alt
text, captions and text alternatives; Q-1163 (decision: four kinds of organisation, guide links only).

## Deliverables
1. **Use cases**: four to six concrete scenarios, each two to four sentences with a link to the guide
   page that shows how: a retailer and its suppliers exchanging orders, invoices and despatch advices
   in EDIFACT with acknowledgements; a supplier turning its ERP's CSV or JSON into its customer's EDI
   and back; a file drop over SFTP or a pushed file over AS2 or HTTP translated and delivered; an
   X12 flow using customer-supplied definitions (described by name only, no transaction set layout or
   ids, ADR-012); onboarding the next partner from a model partner. Invented partner names and
   identifiers only (the starter kit's or new ones on the RFC 2606 pattern); no UNECE text (Q-1095).
2. **Who can use it**: the kinds of organisation of the Q-1163 decision, one sentence each, and a
   table of the four roles (Admin, Developer, Operator, Viewer) with what each does with Spur, linking
   the access guide. The table's permissions are derived from, or tested against, the console's role
   rules, so a changed permission fails the build.
3. **Feature tour**: one block per feature, each a short paragraph, a WP-1002 screenshot pair where
   the console has a screen, and a link to its guide page: routes (inbound and outbound legs,
   passthrough), mappings and the visual mapper, grammars, tracking and search (Documents, trace,
   business reference search), acknowledgements, and the MCP server (text only, no screenshot; local
   and hosted as the code and guide describe them, payload access off by default). WP-1002's clips (at
   most 4, Q-1162) sit beside the features they show, for example a route being built, the visual
   mapper, and tracking a document. Each clip uses its manifest caption and text alternative, and its
   poster stands in under reduced motion (Q-1161).
4. **How it works**: one hand-authored, accessible SVG diagram (`docs/landing/assets/how-it-works.svg`)
   of partners, channels, routes, mappings, delivery and acknowledgements, with `title`, `desc` and a
   text list beneath that says the same in words. Theme-aware through `currentColor` or a CSS media
   query inside the SVG; no script, fonts or external references (WP-1001 rules). A diagram is not a
   screenshot, so WP-1002's script does not apply to it.
5. **Get started**: three links, no other call to action (Q-1163): the first route in 15 minutes
   (`getting-started.md`), the starter kit (`starter-kit.md`) and the guide home (`index.md`).
6. **Claims register** `docs/landing/claims.yaml`: every factual sentence or table cell about
   behaviour, with the test name, code path or guide page that backs it. A test fails when a landing
   fragment holds a sentence id with no register entry, or a register entry names a guide page or
   anchor that `dist/index.json` lacks. Hosting is described only as the code supports it (runs on a
   laptop with Docker; designed for the operator's own AWS account through the CDK app), never as
   released, available as a service or production-ready (Q-1092).
7. The page's title and summary sentence, written to the same rules.

## Acceptance criteria
- [ ] AC1 Build: `pnpm landing:build` passes with all five parts filled; output is byte-identical
  across two builds (REQ-WEB-018).
- [ ] AC2 Link check: every guide link resolves to a page and anchor in `dist/index.json`; every
  use case and every feature links its guide page; get started holds exactly the three links of
  deliverable 5 (REQ-WEB-019, Q-1163).
- [ ] AC3 Who can use it: the role table matches the console's role rules and the section 15 matrix
  (test); it names exactly Admin, Developer, Operator and Viewer.
- [ ] AC4 No unbacked claim: every claim id in the fragments has a register entry with a test name,
  code path or guide anchor that exists (test); the reviewer checks each entry and lists them in the
  PR; the WP-1001 wording check passes with no new exception for release wording (Q-1092,
  REQ-WEB-021).
- [ ] AC5 Invented data: partner names, identifiers and hosts are invented (RFC 2606 hosts,
  documentation addresses); no ASC X12 transaction set id or layout, no UNECE directory text (test scan
  plus reviewer check; ADR-012, Q-1095).
- [ ] AC6 Screenshots and clips: every image on the page is either a WP-1002 shot in the manifest,
  with its alt text, or the how-it-works SVG. Every clip is a WP-1002 clip in the manifest, with its
  poster, caption and text alternative. Nothing is added by hand (the WP-1002 manifest check passes).
- [ ] AC7 Accessibility: the WP-1001 axe check passes in light and dark with the full content; heading
  levels do not skip; the diagram has `title`, `desc` and an equivalent text list; link text says
  where each link goes (no "click here"; test over the HTML). Every clip's text alternative lists the
  steps the clip shows. With reduced motion, the posters stand in for the clips (REQ-WEB-007, Q-1161).
- [ ] AC8 No third party and size budget: the built page makes no external request. It stays within
  the Q-1162 budget: stills per theme, plus at most 4 clips, each under 1.5 MB and 20 seconds, and
  under 5 MB in total (WP-1001 checks).

## Test plan
Vitest in `tools/docs-site`: role table against the role rules, claims register against fragments and
the index, link text, diagram accessibility, invented-data scan. The WP-1001 Playwright axe check with
full content.

## Out of scope
New guide pages or changes to them beyond fixing a link anchor (the guide is P9's); new screenshots
or clips (rerun WP-1002's script instead); serving (WP-1004); sign-up, contact, pricing or analytics; any
claim about a hosted service, release or support.

## Frozen contracts
None.

## Size
About 900 to 1,400 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
