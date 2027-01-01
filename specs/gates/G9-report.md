# Gate G9 report: public landing page (P10)

Prepared by: (station) · Date: (date) · Commit: `(sha)` (origin/main, after #(pr))
Spec refs: section 17 "Phase gates" G9 items 1 to 6; section 18 P10 (WP-1001 to WP-1005);
REQ-WEB-018 to REQ-WEB-021; ADR-012; Q-1092; Q-1095; Q-1160; Q-1161; Q-1162; Q-1163;
`docs/runbooks/g9-verification.md`

The gatekeeper decides. You approve Gate G9 by merging the pull request of the gate-report run
that fills in this template, not the pull request that adds the template (WP-1005).

This is the template WP-1005 delivers. A gate-report run fills each **Result** field, the
recommendation, the runbook records and the automated checks, and leaves every evidence line in
place. Each evidence item names a test file in backticks, then `›` and the title of a test or
describe declaration in double quotes, or names a runbook step (`G9-nn`).
`tools/docs-site/test/g9-report.test.ts` (in `pnpm verify`) fails when an item has none, a cited
test is gone or skipped, a cited step is not in the runbook, a Result field is filled in this
template, or a sentence of the landing page's claims register or a row of its role table is
missing from the review table. The items are the proof the gate asks for, not every test: search
the repository for the work package or requirement id to see the rest.

Result values: **Met** or **Not met**. G9 releases nothing: whatever the result, no page calls
the product released or production-ready (Q-1092).

## Recommendation: (GO / NO-GO)

(One paragraph: which items are met, which are not, what approving accepts.)

## Pass conditions (section 17, G9)

### Item 1: the builds pass from a clean checkout; deterministic; guide links resolve; no new dependency

- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-018 AC1 the CLI writes dist-landing from docs/landing after the guide build, byte-identical twice"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-018 AC1 the manifest lists each output file with its size and SHA-256"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-018 AC1 the CLI fails and writes nothing without the guide index or on a problem"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-019 AC2 the get-started links pass against the guide index"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-019 AC2 a guide link to a missing page fails with the file, key and target"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-019 AC2 a guide link to a missing anchor fails with the file, key and target"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-019 WP-901b a link to a planned guide page fails the landing link check"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-019 WP-1003 AC2 every link on the page goes into the guide or to a part of the page"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC3 REQ-WEB-019 every guide link on the page opens a guide page under /docs with its anchor"
- `tools/docs-site/test/landing.test.ts` › "WP-901 AC1 the guide build writes no landing file and keeps its stylesheet"
- `tools/repo-checks/test/license-check.test.ts` › "REQ-SEC-010 license gate rejects GPL-3.0 dev dependency and names package and license"
- Clean checkout, `pnpm docs:build`, `pnpm landing:build` twice, the console build, `pnpm license:check`
  and the lockfile since G8: runbook step G9-02.
- The link check against `dist/index.json`, the license gate and the osv gate on the commit:
  runbook step G9-01 (`verify` shards and the `osv-scanner` job).
- **Result**:

### Item 2: five parts in order; the role table; get started

- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-018 WP-1003 AC1 the real page builds with all five parts filled and no placeholder"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-007 AC3 a missing part fails with the file and key"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-007 AC3 parts out of order fail with the file and key"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-019 Q-1163 WP-1003 AC3 the role table names exactly Admin, Developer, Operator and Viewer"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-004 WP-1003 AC3 each Yes and No equals the console role rules and the section 15 matrix"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-004 WP-1003 AC3 a changed console permission would fail the table check"
- `tools/docs-site/test/landing-content.test.ts` › "Q-1163 WP-1003 AC3 the kinds of organisation are the four of the decision, one sentence each"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-019 Q-1163 WP-1003 AC2 get started holds exactly the three guide links"
- `tools/docs-site/test/landing-content.test.ts` › "Q-1163 WP-1003 AC2 the page offers no sign-up, contact, pricing, trial or download"
- CI on the commit: runbook step G9-01.
- **Result**:

### Item 3: served by the console signed out, with nothing from elsewhere

- `apps/web/test/landing-route.test.ts` › "WP-1004 AC2 REQ-WEB-002 /welcome is public, with the console security headers, no script and no cookie"
- `apps/web/test/landing-route.test.ts` › "WP-1004 AC2 REQ-WEB-002 Q-1160 / and tenant paths still send a signed-out visitor to sign-in"
- `apps/web/test/landing-route.test.ts` › "WP-1004 AC4 REQ-WEB-018 the served page has no script, inline style or handler and loads nothing from elsewhere"
- `apps/web/test/landing-route.test.ts` › "WP-1004 AC1 AC8 the console serves the files the landing build writes, byte for byte"
- `apps/web/test/landing-route.test.ts` › "WP-1004 AC2 an unknown or escaping path is 404, and no path redirects elsewhere"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-018 AC4 the output has no script, event attribute, javascript: URL or outside reference"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-018 AC4 the third-party scan itself catches each case"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC2 AC4 REQ-WEB-018 Q-1160 /welcome loads signed out with the security headers, no script, no cookie and nothing from elsewhere"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC2 REQ-WEB-002 / and tenant paths still send a signed-out visitor to sign-in"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC8 the served page is the built page, byte for byte"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC3 REQ-WEB-019 the sign-in page and the guide home link to the landing page"
- `apps/web/test/sign-in.test.tsx` › "WP-1004 AC3 AC8 REQ-WEB-019 Q-1160 the page links the landing page once, with no release wording"
- The page on a clean local stack, signed out, in both themes: runbook step G9-05.
- Console journeys on the commit: runbook step G9-03.
- **Result**:

### Item 4: accessibility in both themes, keyboard, diagram, clips; the manual passes

- `apps/web/e2e/landing.spec.ts` › "REQ-WEB-007 WP-1001 AC5 ${name} has no WCAG 2.2 AA axe violation in the ${colorScheme} scheme"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC5 REQ-WEB-007 the landing page has no WCAG 2.2 AA axe violation in the ${colorScheme} theme"
- `apps/web/e2e/landing.spec.ts` › "REQ-WEB-007 WP-1001 AC5 ${name}: every link and clip control is reached by Tab with visible focus"
- `apps/web/e2e/landing.spec.ts` › "REQ-WEB-007 WP-1001 AC5 ${name}: the skip link is first and moves focus to main"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC5 WP-1006 AC8 REQ-WEB-007 the skip link is first, moves focus to main, and Tab reaches every link, clip control and transcript with visible focus"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-007 AC3 the built page has lang, one h1, one h2 per part, a skip link and landmarks"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-007 WP-1003 AC7 the diagram has a title, a desc and a text list that says the same"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-007 WP-1003 AC7 every link text says where the link goes"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-007 WP-1003 AC7 heading levels do not skip"
- `tools/docs-site/test/landing.test.ts` › "Q-1161 WP-1006 AC8 a clip renders with controls, sound, captions, playsinline, preload none, poster, caption, steps and transcript"
- `tools/docs-site/test/landing.test.ts` › "Q-1161 AC10 WP-1006 AC8 reduced motion hides the video and shows the poster, without script"
- `tools/docs-site/test/landing.test.ts` › "Q-1161 AC10 a clip without a poster or without a text alternative fails with the file and key"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-007 Q-1161 WP-1003 AC7 every clip on the page has steps tied to it, and a poster for reduced motion"
- `apps/web/e2e/welcome.spec.ts` › "WP-1006 AC8 REQ-WEB-020 clips never autoplay, load only when started, play with sound and show their captions"
- `apps/web/e2e/landing.spec.ts` › "Q-1161 WP-1001 AC5 with reduced motion each clip shows its poster and no video is visible"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC5 WP-1006 AC8 Q-1161 with reduced motion each clip shows its poster, steps and transcript and no video is visible"
- `apps/web/test/landing-clips.test.ts` › "REQ-WEB-020 WP-1006 AC4 every clip has its narration, and each scripted step a line, in order"
- `apps/web/test/landing-clips.test.ts` › "REQ-WEB-020 WP-1006 AC7 each line of each clip has a region whose text is at least 16 px at its scale"
- `tools/docs-site/test/landing-shots.test.ts` › "WCAG 1.2.2 WP-1006 AC3 the caption check parses WebVTT and checks each cue"
- Console journeys on the commit: runbook step G9-03.
- Keyboard-only and reduced-motion pass in both themes: runbook step G9-06.
- Screen reader pass: runbook step G9-07.
- Each clip played in current Chrome, Firefox and Safari: runbook step G9-08.
- Record (placeholder: filled from G9-06, G9-07 and G9-08: browsers, screen reader and versions,
  Tab stops per theme, what was skipped, unclear or out of order, each clip's playback)
- **Result**:

### Item 5: size budget per theme, clips included; shots and clips from the script, regenerated

- `tools/docs-site/test/landing.test.ts` › "Q-1162 WP-1006 AC2 the budget constant holds the decided numbers, with CR-178 clip limits"
- `tools/docs-site/test/landing.test.ts` › "Q-1162 AC6 HTML and CSS over budget fail with the file and size"
- `tools/docs-site/test/landing.test.ts` › "Q-1162 AC6 stills over 2 MB or over 12 per theme fail with the theme and value"
- `tools/docs-site/test/landing.test.ts` › "WP-1006 AC2 a fifth clip, a clip of 6 MB or 90 s and clips of 18 MB fail"
- `tools/docs-site/test/landing.test.ts` › "Q-1162 AC6 the build reports each file, each clip duration and the totals per theme"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC6 AC7 Q-1162 REQ-WEB-020 page load in the ${colorScheme} theme stays in budget, loads no clip and serves manifest bytes"
- `tools/docs-site/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 AC2 the committed assets match their manifest and the page builds"
- `tools/docs-site/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 AC2 a PNG or WebM whose bytes differ from its hash fails the build"
- `tools/docs-site/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 AC2 a fixture PNG absent from the manifest fails the build"
- `tools/docs-site/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 AC7 a generated PNG with a text chunk fails, even with a matching hash"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-020 WP-1003 AC6 every image is a manifest shot or the diagram, and no clip is added by hand"
- `apps/web/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 AC1 the lists are valid: six to eight shots in both themes, at most four clips"
- `apps/web/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 Q-1218 the capture refuses to start when CI or GITHUB_ACTIONS is set"
- `apps/web/e2e/welcome.spec.ts` › "WP-1006 AC9 Q-1259 a clip is a static file: video/webm, byte ranges and the security headers, signed out"
- `tools/docs-site/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1006 AC3 a narration file whose hash differs from the manifest fails as stale"
- `apps/web/test/landing-clips.test.ts` › "REQ-WEB-020 WP-1006 AC6 Q-1257 with no ffmpeg on PATH the script fails before capture with the install command"
- `tools/repo-checks/test/workflow-check.test.ts` › "WP-1002 WP-1006 AC10 Q-1218 a workflow that runs the landing capture fails: %s"
- The capture itself: `apps/web/e2e/landing/capture.spec.ts` › "WP-1002 AC1 AC8 REQ-WEB-020 @landing-shots the feature tour from the starter kit on the local stack"
- The clip tools are those of CR-178 (the voice runtime is the only new, dev-only dependency): runbook step G9-02.
- The set regenerated from the reviewed commit, locally, and each still and clip checked against
  its screen, caption and steps: runbook step G9-04.
- Record (placeholder: filled from G9-04: the manifest's commit, capture time, counts and totals
  per theme, each shot and clip checked, the pull request that committed the set)
- **Result**:

### Item 6: claims and clean room

- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-021 WP-1003 AC4 every sentence on the page has a register entry, and every entry is on the page"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-021 WP-1003 AC4 every backing names a guide anchor in the index, a file or a test that exists"
- `tools/docs-site/test/g9-report.test.ts` › "WP-1005 AC2 every claims register entry and role table row has a review row, and no row names another"
- `tools/docs-site/test/g9-report.test.ts` › "WP-1005 AC2 each contradiction is fixed or recorded"
- `tools/docs-site/test/landing-content.test.ts` › "ADR-012 Q-1095 WP-1003 AC5 the page and its sources hold no standard term, set id or real partner"
- `tools/docs-site/test/g9-report.test.ts` › "WP-1005 AC6 ADR-012 Q-1095 the clean-room scan passes over docs/landing"
- `tools/docs-site/test/clean-room.test.ts` › "WP-911 AC3 G8 item 8 the clean-room scan passes on the repository"
- `tools/docs-site/test/landing-content.test.ts` › "Q-1092 WP-1003 AC4 the wording check passes with no exception, and hosting is described as the code supports it"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-021 AC8 a host outside RFC 2606 and an address outside the documentation ranges fail"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-021 the landing page names no work package, question or change request"
- Review table read by the spec owner: runbook step G9-09.
- **Result**:

## Review table

Each sentence of the landing page, by its id in the claims register (`docs/landing/claims.yaml`),
and each row of the role table (`table:<role>`, its four Yes and No cells in column order) was
read against the code, its tests and the guide, not only the register's backing (WP-1005
deliverable 1). "Page text" quotes the start of the sentence as the register holds it. A
contradiction is **Fixed** on the page when the code is right, or **Recorded** with a question
when the code is wrong. The register's own backings are checked by
`tools/docs-site/test/landing-content.test.ts` on every commit.

| Row | Page text | Checked against | Contradictions |
| --- | --- | --- | --- |
| `summary` | Spur receives business documents from trading partners,… | `docs/guide/concepts.md`, `packages/engine/src/handler.ts`, `packages/tracking/src/store.ts` | None |
| `use-intro` | A few of the flows Spur runs. | `docs/landing/use-cases.md` (five flows follow) | None |
| `use-invented` | The partners and files in them are… | `tools/docs-site/test/landing-content.test.ts` (invented-data scan), `packages/starter-kit/kit/partners.json` | None |
| `use-edifact-title` | Orders, invoices and despatch advices in EDIFACT. | `docs/guide/grammars/edifact.md`, `tools/edifact-importer/src` | None |
| `use-edifact-grammars` | A retailer and its suppliers exchange them… | `tools/edifact-importer/src`, `apps/web/src/lib/grammars/edifact-import.ts`, `docs/guide/grammars/edifact.md` | None |
| `use-edifact-acks` | Spur sends acknowledgements for the files it… | `packages/engine/src/acks/contrl.ts`, `packages/engine/src/acks/match.ts`, `packages/engine/src/acks/sweep.ts`; the acknowledgement grammar comes from the same download, as the sentence before says | None |
| `use-edifact-read` | Read UN/EDIFACT directories and acknowledgements. | `docs/guide/grammars/edifact.md`, `docs/guide/acknowledgements.md` | None |
| `use-erp-title` | From CSV or JSON to the customer's… | `packages/starter-kit/kit/mappings.json` | None |
| `use-erp-out` | A supplier's ERP writes orders as CSV… | `packages/engine/src/envelope/profile.ts`, `docs/guide/starter-kit.md` (sending X12) | None |
| `use-erp-back` | EDI that comes back is mapped to… | `packages/starter-kit/kit/mappings.json` (`KIT-X12-TO-JSON`) | None |
| `use-erp-kit` | The starter kit does both, from JSON… | `packages/starter-kit/kit/partners.json`, `packages/starter-kit/expected`, `packages/starter-kit/test/build.test.ts` | None |
| `use-files-title` | A file dropped over SFTP, or pushed… | `docs/guide/channels/index.md` (directions) | None |
| `use-files-in` | A partner drops a file in an… | `packages/channels/src/http-in`, `packages/channels/src/as2`, `docs/guide/channels/sftp.md` | None |
| `use-files-flow` | An inbound channel receives it, a route… | `packages/engine/src/handler.ts`, `docs/guide/concepts.md` (routes) | None |
| `use-files-read` | The channels guide covers each type. | `docs/guide/channels/index.md` | None |
| `use-x12-title` | X12 with definitions you supply. | `specs/adr/012-x12-definitions.md` | None |
| `use-x12-import` | Spur ships the X12 envelope only, so… | `apps/cli/src/grammar`, `docs/guide/grammars/x12.md`, `specs/adr/012-x12-definitions.md` | None |
| `use-x12-envelope` | Spur then writes the envelopes and numbers… | `packages/engine/src/acks/x12.ts` (a 997 or 999 is laid out from the tenant grammar), `docs/guide/acknowledgements.md` (what Spur needs to send them) | Fixed: the sentence said Spur sends X12 acknowledgements with no condition; it now says the acknowledgement must be described too |
| `use-x12-read` | Read X12 definitions. | `docs/guide/grammars/x12.md` | None |
| `use-onboard-title` | The next partner, set up like the… | `docs/guide/onboarding.md` | None |
| `use-onboard-flow` | The guided flow New partner from a… | `apps/web/src/lib/config/new-from-model.ts` (profiles, channels, routes, rules) | None |
| `use-onboard-checklist` | Each partner's go-live checklist then shows what… | `apps/web/src/lib/go-live.ts` | None |
| `use-onboard-read` | Read partner onboarding. | `docs/guide/onboarding.md` | None |
| `who-intro` | Spur is built for four kinds of… | `tools/docs-site/test/landing-content.test.ts` (the four kinds of the decision) | None |
| `who-retail` | Retailers and buyers send orders to their… | `docs/guide/acknowledgements.md`, `docs/guide/grammars/edifact.md` | None |
| `who-supplier` | Suppliers and manufacturers turn their customers' EDI… | `packages/starter-kit/kit/mappings.json`, `docs/guide/mappings/index.md` | None |
| `who-logistics` | Logistics and fulfilment providers collect files over… | `packages/channels/src` (sftp, ftp, as2, http, mail types), `docs/guide/channels/index.md` | None |
| `who-integrators` | Integrators and software teams run Spur for… | `docs/guide/concepts.md` (tenants and roles), `apps/api/src/auth.ts` | None |
| `who-roles-intro` | Inside a tenant, each person has one… | `packages/ui/src/roles.ts` | None |
| `who-roles-order` | Each role can do everything the roles… | `packages/ui/src/roles.ts` (`roleAtLeast`), `tools/docs-site/test/landing-content.test.ts` | None |
| `who-roles-enforced` | The console hides or disables what a… | `docs/guide/concepts.md` (tenants and roles), `apps/api/src/auth.ts` | Fixed: the page said the console hides what a role may not do; the console hides or disables it, as the guide says |
| `who-admin` | Runs the tenant: invites people, sets their… | `packages/ui/src/roles.ts` (`manageUsers`, `manageApiKeys`, `setChannelSecret`, `applyBundle`) | None |
| `who-developer` | Builds the integrations: partners, channels, routes, grammars,… | `packages/ui/src/roles.ts` (`editConfig`, `editGrammar`, `editMapping`, `editCodeList`, `publish`) | None |
| `who-operator` | Runs the daily flow: follows files, downloads… | `packages/ui/src/roles.ts` (`downloadPayload`, `retry`, `reprocess`, `resend`) | None |
| `who-viewer` | Watches the flow: dashboards, lists, traces and… | `packages/ui/src/roles.ts` (`view`), `docs/guide/concepts.md` | None |
| `who-scoped` | A membership can also be limited to… | `docs/guide/admin/access.md` (partner-scoped memberships) | None |
| `who-read` | Read access management for every permission. | `docs/guide/admin/access.md` | None |
| `tour-routes-title` | Routes. | `docs/guide/concepts.md` (routes) | None |
| `tour-routes-legs` | A route ties inbound legs, which say… | `packages/engine/src/envelope/merge.ts`, `docs/guide/concepts.md` (routes) | None |
| `tour-routes-passthrough` | A passthrough route checks each file against… | `packages/engine/test/parse/passthrough.test.ts`, `docs/guide/starter-kit.md` (`KIT-XML-PASS`) | None |
| `tour-routes-runs` | A route runs on a schedule, when… | `packages/engine/src/runs/schedules.ts`, `packages/engine/src/runs/receive.ts`, `docs/guide/concepts.md` | None |
| `tour-routes-read` | Read about routes in Concepts. | `docs/guide/concepts.md` | None |
| `tour-mappings-title` | Mappings and the visual mapper. | `docs/guide/mappings/index.md`, `docs/guide/mappings/visual.md` | None |
| `tour-mappings-sandbox` | A mapping is a TypeScript script that… | `packages/script-runtime/src/sandbox`, `docs/guide/mappings/index.md` (limits) | None |
| `tour-mappings-tests` | Saving a draft runs its test cases,… | `packages/ui/src/roles.ts` (`overridePublish`), `docs/guide/mappings/index.md` | None |
| `tour-mappings-visual` | The Visual tab shows the same script… | `packages/mapping-graph/src/print.ts`, `apps/web/e2e/journeys/10-visual-mapper.spec.ts` | None |
| `tour-mappings-read` | Read mappings and the visual mapping canvas. | `docs/guide/mappings/index.md`, `docs/guide/mappings/visual.md` | None |
| `tour-grammars-title` | Grammars. | `docs/guide/grammars/index.md` | None |
| `tour-grammars-what` | A grammar describes one message type in… | `packages/grammar-packs/samples`, `docs/guide/concepts.md` (grammars) | None |
| `tour-grammars-versions` | A draft is tested against a sample… | `docs/guide/grammars/index.md` (drafts, versions and publishing) | None |
| `tour-grammars-sources` | Spur ships invented samples, imports the X12… | `apps/web/src/lib/grammars/edifact-import.ts`, `tools/edifact-importer/src`, `docs/guide/grammars/x12.md` | None |
| `tour-grammars-read` | Read getting grammars. | `docs/guide/grammars/index.md` | None |
| `tour-tracking-title` | Tracking and search. | `docs/guide/concepts.md` (artifacts, runs and traces) | None |
| `tour-tracking-records` | Spur records every file received, every document… | `packages/tracking/src/store.ts` | None |
| `tour-tracking-screens` | The Inbound, Documents, Outbound and Errors screens… | `apps/web/src/lib/nav.ts`, `apps/web/src/lib/trace-query.ts` (business, control, filename and id searches) | None |
| `tour-tracking-immutable` | Stored payloads never change, and a retry… | `docs/guide/concepts.md`, `packages/engine/src/runs/retry.ts` | None |
| `tour-tracking-read` | Read artifacts, runs and traces. | `docs/guide/concepts.md` | None |
| `tour-acks-title` | Acknowledgements. | `docs/guide/acknowledgements.md` | None |
| `tour-acks-send` | Spur writes EDIFACT and X12 acknowledgements itself… | `packages/engine/src/acks/generate.ts`, `docs/guide/acknowledgements.md` | Fixed: "writes them itself" left out that each needs its grammar in the tenant; the next sentence now says so |
| `tour-acks-grammar` | Each one needs its grammar in the… | `packages/engine/src/acks/generate.ts` (`ACK_NOT_SENT`), `docs/guide/acknowledgements.md` (what Spur needs to send them) | Fixed: sentence added for the contradiction above |
| `tour-acks-match` | Acknowledgements that partners send back are matched… | `packages/engine/src/acks/match.ts`, `packages/engine/src/acks/sweep.ts` | None |
| `tour-acks-read` | Read acknowledgements. | `docs/guide/acknowledgements.md` | None |
| `tour-mcp-title` | The MCP server. | `docs/guide/integrate/mcp.md` | None |
| `tour-mcp-tools` | An AI assistant can search documents, follow… | `apps/mcp/src/read-tools.ts`, `apps/mcp/src/write-tools.ts` | None |
| `tour-mcp-modes` | It runs locally beside the command line… | `apps/mcp/src/bin.ts`, `apps/mcp/src/hosted.ts` | None |
| `tour-mcp-credential` | Each call is an API request with… | `apps/mcp/src/client.ts` | None |
| `tour-mcp-payload` | Document contents are off by default, and… | `apps/mcp/src/payload-tools.ts`, `docs/guide/integrate/mcp.md` (payload access) | None |
| `tour-mcp-read` | Read MCP server. | `docs/guide/integrate/mcp.md` | None |
| `how-desc-in` | A sending partner delivers a file to… | `docs/landing/assets/how-it-works.svg`, `docs/guide/concepts.md` | None |
| `how-desc-flow` | A route parses it with a grammar… | `docs/landing/assets/how-it-works.svg`, `docs/guide/envelopes.md` (envelopes only for X12, EDIFACT, TRADACOMS and IDoc) | Fixed: the diagram description said every result is enveloped; it now says an EDI result |
| `how-desc-acks` | Acknowledgements flow back between the partners. | `docs/landing/assets/how-it-works.svg`, `docs/guide/concepts.md` | None |
| `how-step-channel` | A sending partner delivers a file to… | `docs/guide/channels/index.md` (inbound types), `packages/channels/src/database` | Fixed: the list of inbound channels left out the database channel |
| `how-step-parse` | A route collects the file and parses… | `packages/engine/src/parse`, `docs/guide/concepts.md` | None |
| `how-step-rule` | A translation rule picks the mapping for… | `packages/engine/src/rules/resolve.ts` | None |
| `how-step-envelope` | For EDI output, Spur wraps it in… | `docs/guide/envelopes.md`, `packages/engine/src/envelope/profile.ts` | Fixed: the step said every output is enveloped; it now says EDI output, as the guide says |
| `how-step-acks` | Acknowledgements go back to the sending partner,… | `packages/engine/src/acks/generate.ts`, `packages/engine/src/acks/match.ts` | None |
| `how-step-trace` | Every step is recorded, so each file… | `packages/tracking/src/store.ts`, `docs/guide/concepts.md` | None |
| `how-hosting` | Spur runs on a laptop with Docker… | `docker/compose.yaml`, `infra/cdk/bin/spur.ts`, `tools/docs-site/test/landing-content.test.ts` (wording check) | None |
| `how-read` | Read concepts for each part in more… | `docs/guide/concepts.md` | None |
| `start-tutorial` | Build a first route in 15 minutes… | `apps/web/e2e/journeys/12-getting-started.spec.ts` | None |
| `start-kit` | Import the starter kit and try its… | `docs/guide/starter-kit.md`, `packages/starter-kit/test/build.test.ts` | None |
| `start-guide` | Read the user guide from the start. | `docs/guide/index.md` | None |
| `clip-build-route-open-form-1` | We select New route on the Routes list. | `docs/guide/concepts.md#routes`, `apps/web/src/components/config` (narration, WP-1006) | None |
| `clip-build-route-open-form-2` | A route ties the legs that collect files to the legs… | `docs/guide/concepts.md#routes` (narration, WP-1006) | None |
| `clip-build-route-code-name-1` | We type a code and a name for the route. | `docs/guide/concepts.md#routes`, `apps/web/src/components/config` (narration, WP-1006) | None |
| `clip-build-route-code-name-2` | The name says what it does: CSV orders to JSON. | `apps/web/e2e/landing/capture.spec.ts` (narration, WP-1006) | None |
| `clip-build-route-inbound-leg-1` | We add an inbound leg. | `docs/guide/concepts.md#routes` (narration, WP-1006) | None |
| `clip-build-route-inbound-leg-2` | It names the channel files arrive on, their format and… | `docs/guide/concepts.md#routes`, `packages/starter-kit/kit/routes.json` (narration, WP-1006) | None |
| `clip-build-route-outbound-leg-1` | We add an outbound leg. | `docs/guide/concepts.md#routes` (narration, WP-1006) | None |
| `clip-build-route-outbound-leg-2` | It sends each result on through the kit JSON channel. | `packages/starter-kit/kit/routes.json` (narration, WP-1006) | None |
| `clip-build-route-review-1` | We look over the two legs together. | `apps/web/e2e/landing/capture.spec.ts` (narration, WP-1006) | None |
| `clip-build-route-review-2` | A route can collect from several inbound legs and send… | `docs/guide/concepts.md#routes` (narration, WP-1006) | None |
| `clip-build-route-close-1` | We close the form without saving, so the starter kit… | `apps/web/e2e/landing/capture.spec.ts` (narration, WP-1006) | None |
| `clip-edit-mapping-open-list-1` | We start on the Mappings list. | `docs/guide/mappings/index.md` (narration, WP-1006) | None |
| `clip-edit-mapping-open-list-2` | A mapping is a TypeScript script that turns one document… | `docs/guide/mappings/index.md#how-a-mapping-runs` (narration, WP-1006) | None |
| `clip-edit-mapping-open-mapping-1` | We open the kit mapping that turns a CSV order into… | `docs/guide/starter-kit.md#what-is-inside`, `packages/starter-kit/kit/mappings.json` (narration, WP-1006) | None |
| `clip-edit-mapping-open-mapping-2` | The studio opens on its script in the Code tab. | `docs/guide/mappings/visual.md#the-visual-mapping-canvas` (narration, WP-1006) | None |
| `clip-edit-mapping-visual-tab-1` | We switch to the Visual tab. | `docs/guide/mappings/visual.md#code-and-visual-over-one-draft` (narration, WP-1006) | None |
| `clip-edit-mapping-visual-tab-2` | It shows the same script as numbered steps on a canvas,… | `docs/guide/mappings/visual.md#the-visual-mapping-canvas`, `docs/guide/mappings/visual.md#what-the-canvas-shows` (narration, WP-1006) | None |
| `clip-edit-mapping-canvas-1` | We move to the first node and go down with the arrow… | `docs/guide/mappings/visual.md#keyboard` (narration, WP-1006) | None |
| `clip-edit-mapping-canvas-2` | Read nodes take fields from the input, and target nodes… | `docs/guide/mappings/visual.md#what-the-canvas-shows` (narration, WP-1006) | None |
| `clip-edit-mapping-keyboard-1` | We keep moving from node to node. | `docs/guide/mappings/visual.md#keyboard` (narration, WP-1006) | None |
| `clip-edit-mapping-keyboard-2` | Everything the canvas does with a mouse can be done from… | `docs/guide/mappings/visual.md#keyboard` (narration, WP-1006) | None |
| `clip-edit-mapping-wrap-up-1` | An edit on the canvas changes the script at once, and… | `docs/guide/mappings/visual.md#code-and-visual-over-one-draft` (narration, WP-1006) | None |
| `clip-track-document-open-inbound-1` | We start on the Inbound list. | `docs/guide/concepts.md#artifacts-runs-and-traces`, `apps/web/src/components/inbound-screen.tsx` (narration, WP-1006) | None |
| `clip-track-document-open-inbound-2` | It shows each file Spur received, with its stage and its… | `apps/web/src/components/inbound-screen.tsx` (narration, WP-1006) | None |
| `clip-track-document-open-trace-1` | We open the trace of the kit file kit-orders.csv from… | `apps/web/src/components/inbound-screen.tsx`, `packages/starter-kit/samples/csv-to-json` (narration, WP-1006) | None |
| `clip-track-document-lineage-1` | The trace shows the file's lineage, from the file… | `docs/guide/concepts.md#artifacts-runs-and-traces` (narration, WP-1006) | None |
| `clip-track-document-documents-1` | The file held two kit orders, so Spur parsed two… | `packages/starter-kit/expected/csv-to-json` (narration, WP-1006) | None |
| `clip-track-document-outputs-1` | At the end of the lineage are the two JSON files Spur… | `packages/starter-kit/expected/csv-to-json`, `docs/guide/concepts.md#artifacts-runs-and-traces` (narration, WP-1006) | None |
| `clip-track-document-details-1` | We select a node to read its details beside the graph. | `apps/web/src/components/trace/node-details.tsx` (narration, WP-1006) | None |
| `clip-track-document-wrap-up-1` | Stored files never change, and a retry makes new… | `docs/guide/concepts.md#artifacts-runs-and-traces` (narration, WP-1006) | None |
| `table:Admin` | Admin: Yes, Yes, Yes, Yes | `packages/ui/src/roles.ts`, `tools/docs-site/test/landing-content.test.ts` (each Yes and No against the console rules and the section 15 matrix) | None |
| `table:Developer` | Developer: Yes, Yes, Yes, No | `packages/ui/src/roles.ts` (`setChannelSecret`, `manageUsers` and `manageApiKeys` are Admin) | None |
| `table:Operator` | Operator: Yes, Yes, No, No | `packages/ui/src/roles.ts` (`downloadPayload`, `retry`, `resend` are Operator; `editConfig` Developer) | None |
| `table:Viewer` | Viewer: Yes, No, No, No | `packages/ui/src/roles.ts` (`view` only) | None |

## Automated checks on this commit

| Check | Result |
| --- | --- |
| CI on `main` at the gate commit (runbook step G9-01) | (run id; each job and its conclusion) |
| Clean-checkout builds, determinism, license gate and lockfile (runbook step G9-02) | |
| `pnpm test:e2e` (runbook step G9-03) | |
| Screenshot set regenerated locally from the commit (runbook step G9-04) | |

### Flakes seen

(Each failure re-run alone, with the result.)

## Follow-ups

(New follow-ups found while measuring; each goes in a question or the backlog.)
