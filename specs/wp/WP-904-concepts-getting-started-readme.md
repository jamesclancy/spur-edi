# WP-904: Concepts, a first route in 15 minutes, and an up-to-date README
Phase: P9 · Packages: docs/guide (concepts.md, getting-started.md), README.md, apps/web/e2e/journeys (one stack journey that follows the tutorial) · Depends on: WP-901, WP-903, WP-310, WP-509, WP-511, WP-515, WP-823, WP-827, WP-828, WP-843
Requirements: P9 backlog entry 1 ("concepts, a first route in 15 minutes"; README out of date); section 2; section 3 glossary; REQ-PRT-010; REQ-WEB-004; Q-1092; Q-1124 (decision)

## Goal
A new integration developer reads one concepts page, then follows a tutorial on the local stack that
ends with a file they dropped being translated and delivered, and its trace open in the console,
within 15 minutes of the stack being up. A stack journey performs the same steps with the same values,
so the tutorial cannot drift from the console. The README stops contradicting the code and points to
the guide.

## Inputs
Sections 2, 3, 7, 8, 12 and 14 for behaviour; the local stack (`pnpm stack:up`, `pnpm dev`,
`pnpm dev:web`); the invented CSV and JSON sample grammars (`packages/grammar-packs/samples`); the
existing CSV to JSON stack journey (`apps/web/e2e/journeys/3-csv-json-route.spec.ts`) as a pattern;
the finished P8 config screens (WP-823, WP-827, WP-828).

## Deliverables
1. `docs/guide/concepts.md`: tenants and roles (section 15 matrix in short), partners and identifiers,
   channels, routes with inbound and outbound legs and passthrough, grammars (where they come from:
   samples, customer-supplied X12 definitions, EDIFACT packs generated locally from the operator's
   own UNECE download; Q-1095, ADR-012), mappings and test cases, translation rules and how one is
   chosen (REQ-PRT-010), artifacts, runs and traces, acknowledgements. The P8 features (access
   management, webhooks, synchronous API, MCP server, visual view) each get a short paragraph, the role
   that uses them and the screen, and a link to their guide (WP-912 to WP-914, WP-907; getting grammars:
   WP-919). Links to the glossary terms the console uses.
2. `docs/guide/getting-started.md`: prerequisites, start the stack, sign in, create a partner, two
   `localdir` channels, the sample CSV and JSON grammars, a small mapping with one test case, a route
   and a translation rule; drop the sample file; follow it through Inbound, Documents, Outbound and
   the trace. Each step names the screen, the fields and the exact values, in a marked table the
   journey reads. Invented data only.
3. A stack journey (`@getting-started`) that reads the step tables from the page and performs them in
   order through the console, then checks the delivered file's content.
4. `README.md`: remove claims the code contradicts (for example that `packages/engine`, `apps/worker`
   and `apps/indexer` are not in the repository), add a "Use Spur" section linking the guide, and keep
   the contributor orientation. Neither the README nor the guide calls the product released, v1.0 or
   production-ready (Q-1092).

## Acceptance criteria
- [ ] AC1 The `@getting-started` journey passes on the local stack, performing every step of the page
  with the values in its tables; changing a value in the page without the console agreeing fails it.
- [ ] AC2 The journey's steps, from first sign-in to the delivered file, take under 15 minutes of
  scripted time, measured and printed by the journey (P9 backlog entry 1).
- [ ] AC3 Every console term the concepts page uses matches the console's labels or the section 3
  glossary; the reviewer checks each claim against a test or code path and lists them in the PR.
- [ ] AC4 The README names no missing package that exists, links the guide, and says nothing about
  release status that Q-1092 forbids.
- [ ] AC5 The pages use invented partner names, identifiers and hosts only (`example.com`,
  `example.net`; RFC 2606), and no X12 transaction set or UNECE text (ADR-012, Q-1095).
- [ ] AC6 `pnpm docs:build` passes with both pages in the navigation.

## Test plan
One Playwright stack journey; a unit test that the page's step tables parse; the docs build link check.

## Out of scope
Channel guides (WP-905); envelopes and acknowledgements (WP-906); the cookbook (WP-907); the P8
feature and grammar guides (WP-912 to WP-914, WP-919); console help links (WP-910).

## Frozen contracts
None.

## Size
About 700 to 1,100 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
