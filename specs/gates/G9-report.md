# Gate G9 report: public landing page (P10)

Prepared by: Integrator station · Date: 2027-01-01 · Commit: `26d89f390546b604e102f963bdefe764d44d7b90` (origin/main, after #72)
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

## Recommendation: GO once the spec owner records items 4 and 6 (integrator's recommendation; the spec owner decides)

The gate commit is `26d89f3`, which is `main` after #72 (WP-1002b). #72 fixed the capture and
committed the first screenshot and clip set. On that commit, items 1, 2, 3 and 5 are met.

- The builds pass from a clean checkout, and the landing build is deterministic with the set in it.
- The page is served signed out with no script, no cookie and nothing from another origin.
- The script captured 6 stills in each theme and 3 clips locally, with their manifest. Each still
  matches the screen its alt text names, and each clip matches its caption and steps. All of it is
  within the Q-1162 budget.

Items 4 and 6 pass every automated check, and each clip played to the end in Chromium. Three steps
still need the spec owner:

- the screen reader pass (G9-07);
- playing the clips in Safari, and in Firefox, which is not installed on this machine (G9-08);
- reading the review table (G9-09).

Approving accepts these results on `26d89f3`. It also accepts that the local full `verify`,
coverage, the clean-checkout guide and console builds, the whole `pnpm test:e2e` suite and the
clean-stack check ran on `fa00024`. #72 changes no console source, dependency or guide page, and
CI run 53173046682 passed every job on `26d89f3`. The G9 checks that #72 affects were rerun
locally on `26d89f3`. The recommendation is NO-GO if any of the three pending steps finds a
problem.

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
- **Result**: **Met**. G9-01: CI run 53173046682 on `26d89f3` (`push`) passed every job, among
  them the six `verify` shards (the landing link check against `dist/index.json` and the license
  gate) and `osv-scanner`. The earlier run 53155426029 on `fa00024` also passed every job.
  G9-02 ran in a fresh clone of `fa00024`:
  - `pnpm docs:build` ran 22 tasks with none cached, exited 0 and wrote 54 pages with no problem.
  - The console build exited 0, and `pnpm license:check` printed "License gate passed: 1030
    package versions checked."
  - `pnpm landing:build` exited 0 twice, and `cmp` found the two manifests identical.

  On `26d89f3`, `pnpm landing:build` ran twice again with the committed set: both exited 0, with
  identical manifests and no problem.

  No third-party package version entered the lockfile in P10. Neither `pnpm-lock.yaml` nor any
  `package.json` changed between `fa00024` (the commit the G8 report names) and `26d89f3`. Since
  the first P10 commit (`e9bd813^..26d89f3`), seven commits touched the lockfile, all from P9 or
  stack work packages. They add only importer entries (workspace links, plus `fflate`, `zod`,
  `uuid` and test tools at versions already locked). They add no `packages:` or `snapshots:`
  entry and no integrity hash.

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
- **Result**: **Met**. Every test cited above passed in CI run 53173046682 on `26d89f3` (`verify`
  shards). On `26d89f3` locally, `@spur/docs-site` ran 19 files with 392 tests passed. The built
  page has the five parts in order: its `h2` headings are Use cases, Who can use it, Feature tour,
  How it works and Get started.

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
- **Result**: **Met**.
  - G9-03 on `fa00024`: `pnpm test:e2e` gave "193 passed (5.5m)", with no failure or flake.
  - On `26d89f3`, `e2e/welcome.spec.ts`, `e2e/landing.spec.ts` and the new
    `e2e/landing-ready.spec.ts` gave "24 passed (12.0s)", with the set in the page. These cover the
    security headers, no script, no cookie, no outside request, byte-for-byte serving and the page
    load budget.
  - `apps/web` tests `test/landing-route.test.ts`, `test/landing-shots.test.ts` and
    `test/landing-ready.test.ts`: 32 passed. This was after a rebuild: the first run failed one
    test, because `apps/web` still held an earlier copy of the built page (see "Flakes seen").
  - G9-05 on `fa00024`: the operator (the integrator station) ran a clean local stack (`pnpm
    stack:reset`, no `.data`, then `pnpm dev`) and checked it with curl and a fresh headless
    Chromium 161 context per theme. See "Automated checks". This was an automated browser, not a
    person's private window, and the spec owner may repeat it by hand. One difference from the
    runbook: port 3000 on this machine was held by another program (a Tailscale listener), so the
    console ran on port 3100.

### Item 4: accessibility in both themes, keyboard, diagram, clips; the manual passes

- `apps/web/e2e/landing.spec.ts` › "REQ-WEB-007 WP-1001 AC5 ${name} has no WCAG 2.2 AA axe violation in the ${colorScheme} scheme"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC5 REQ-WEB-007 the landing page has no WCAG 2.2 AA axe violation in the ${colorScheme} theme"
- `apps/web/e2e/landing.spec.ts` › "REQ-WEB-007 WP-1001 AC5 ${name}: every link and clip control is reached by Tab with visible focus"
- `apps/web/e2e/landing.spec.ts` › "REQ-WEB-007 WP-1001 AC5 ${name}: the skip link is first and moves focus to main"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC5 REQ-WEB-007 the skip link is first, moves focus to main, and Tab reaches every link and clip control with visible focus"
- `tools/docs-site/test/landing.test.ts` › "REQ-WEB-007 AC3 the built page has lang, one h1, one h2 per part, a skip link and landmarks"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-007 WP-1003 AC7 the diagram has a title, a desc and a text list that says the same"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-007 WP-1003 AC7 every link text says where the link goes"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-007 WP-1003 AC7 heading levels do not skip"
- `tools/docs-site/test/landing.test.ts` › "Q-1161 AC10 a clip renders with controls, muted, playsinline, preload none, poster, caption and steps"
- `tools/docs-site/test/landing.test.ts` › "Q-1161 AC10 reduced motion hides the video and shows the poster, without script"
- `tools/docs-site/test/landing.test.ts` › "Q-1161 AC10 a clip without a poster or without a text alternative fails with the file and key"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-007 Q-1161 WP-1003 AC7 every clip on the page has steps tied to it, and a poster for reduced motion"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC5 AC6 Q-1161 clips are muted, never autoplay, load only when started and stay in budget"
- `apps/web/e2e/landing.spec.ts` › "Q-1161 WP-1001 AC5 with reduced motion each clip shows its poster and no video is visible"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC5 Q-1161 with reduced motion each clip shows its poster and no video is visible"
- Console journeys on the commit: runbook step G9-03.
- Keyboard-only and reduced-motion pass in both themes: runbook step G9-06.
- Screen reader pass: runbook step G9-07.
- Each clip played in current Chrome, Firefox and Safari: runbook step G9-08.
- Record:
  - G9-06 (operator, automated, supplementary; not a person's manual pass). Headless Chromium
    161.0.8219.4 (Playwright), Ubuntu 26.04.1 LTS.
    - On `fa00024` (page of G9-05, before the set): 26 Tab stops in each theme, the same as the 26
      focusable elements, in reading order. Every stop had visible focus.
    - On `26d89f3` (the built page with the set, served locally): 32 focusable elements, 29 links
      and 3 videos. There were 35 Tab stops in each theme, because Chromium steps through the
      native controls inside each video. Every stop had a visible focus style, and none was
      skipped or trapped.
    - In both, the skip link is the first stop, and Enter moves focus to `main#main`.
    - With reduced motion on `26d89f3`: 0 of 3 videos visible, and each clip's poster shows.
  - G9-07: not done. Pending: needs the spec owner.
  - G9-08 (Chromium, operator, Playwright). Headless Chromium 161.0.8219.4 on Ubuntu 26.04.1 LTS.
    The built page (`tools/docs-site/dist-landing` on `26d89f3`) was served from a local static
    server. Before any clip was started, the page requested no `.webm`. Each clip has `controls`,
    `muted`, `playsinline` and `preload="none"`, no `autoplay`, a poster, and `aria-describedby`
    pointing to its steps list. Each was started by focusing it and pressing Space.
    - `build-route.webm` ("Filling in a new route."): played to `ended`, 5.52 s, 1024 by 640, 138
      frames, 0 audio bytes decoded. Frames show, in order: the Routes list, New route, code
      `KIT-TOUR` and a name typed, an inbound leg (`KIT-CSV-JSON-IN`, CSV, `kit_order_v1`, fixed
      partners), an outbound leg (`KIT-CSV-JSON-OUT`), and the form closed with no new route in
      the list. This matches the five steps.
    - `edit-mapping.webm` ("Opening a mapping in the visual mapper."): played to `ended`, 6.60 s,
      1024 by 640, 165 frames, 0 audio bytes. Frames show the Mappings list, KIT-CSV-TO-JSON
      opened, the Visual tab, and the canvas with the arrow-key controls and a focused node that
      moves. This matches the four steps. At this size the canvas nodes are small, so the move
      from node to node is hard to follow by eye.
    - `track-document.webm` ("Tracking a kit file from Inbound to its trace."): played to `ended`,
      3.08 s, 1280 by 800, 77 frames, 0 audio bytes. Frames show the Inbound list, then the trace
      of `kit-orders.csv` with its lineage graph to the delivered files. This matches the three
      steps.
    - With reduced motion: 0 visible videos and 3 visible posters.
    - Firefox is not installed for Playwright on this machine, so it was not run. Safari is not
      available on Linux. Both are pending: needs the spec owner.
- **Result**: Pending: needs the spec owner (G9-07, and the Safari part of G9-08). Every
  automated check of item 4 passed in CI run 53173046682 and locally on `26d89f3`: axe in both
  themes, keyboard, skip link, diagram text, clip attributes and reduced motion. In Chromium, each
  of the 3 clips started from the keyboard, played muted to the end and loaded only when started
  (record below). The operator's keyboard and reduced-motion pass (G9-06) used an automated
  browser, not a person. The screen reader pass has not been done. Safari playback has not been
  done, and neither has Firefox, because Firefox is not installed for Playwright here.

### Item 5: size budget per theme, clips included; shots and clips from the script, regenerated

- `tools/docs-site/test/landing.test.ts` › "Q-1162 AC6 the budget constant holds the decided numbers"
- `tools/docs-site/test/landing.test.ts` › "Q-1162 AC6 HTML and CSS over budget fail with the file and size"
- `tools/docs-site/test/landing.test.ts` › "Q-1162 AC6 stills over 2 MB or over 12 per theme fail with the theme and value"
- `tools/docs-site/test/landing.test.ts` › "Q-1162 AC6 a fifth clip, a clip over 1.5 MB or 20 s and clips over 5 MB fail"
- `tools/docs-site/test/landing.test.ts` › "Q-1162 AC6 the build reports each file, each clip duration and the totals per theme"
- `apps/web/e2e/welcome.spec.ts` › "WP-1004 AC6 AC7 Q-1162 REQ-WEB-020 page load in the ${colorScheme} theme stays in budget, loads no clip and serves manifest bytes"
- `tools/docs-site/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 AC2 the committed assets match their manifest and the page builds"
- `tools/docs-site/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 AC2 a PNG or WebM whose bytes differ from its hash fails the build"
- `tools/docs-site/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 AC2 a fixture PNG absent from the manifest fails the build"
- `tools/docs-site/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 AC7 a generated PNG with a text chunk fails, even with a matching hash"
- `tools/docs-site/test/landing-content.test.ts` › "REQ-WEB-020 WP-1003 AC6 every image is a manifest shot or the diagram, and no clip is added by hand"
- `apps/web/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 AC1 the lists are valid: six to eight shots in both themes, at most four clips"
- `apps/web/test/landing-shots.test.ts` › "REQ-WEB-020 WP-1002 Q-1218 the capture refuses to start when CI or GITHUB_ACTIONS is set"
- `tools/repo-checks/test/workflow-check.test.ts` › "WP-1002 Q-1218 a workflow that runs the landing capture fails: %s"
- The capture itself: `apps/web/e2e/landing/capture.spec.ts` › "WP-1002 AC1 AC8 REQ-WEB-020 @landing-shots the feature tour from the starter kit on the local stack"
- No new dependency for clips: runbook step G9-02.
- The set regenerated from the reviewed commit, locally, and each still and clip checked against
  its screen, caption and steps: runbook step G9-04.
- Record:
  - The set was captured locally, never in GitHub Actions, by `pnpm landing:shots` through the
    script, with its manifest. It was committed unchanged in PR #72 (WP-1002b), squash-merged as
    `26d89f3`.
  - The manifest names commit `22850cc` (a commit of the #72 branch), capture time
    2027-01-01T16:57:55.099Z, 12 stills (6 shots in light and dark) and 3 clips with their posters.
  - `git diff 22850cc 26d89f3` touches no console source (`apps/web/src`), no package source and
    no dependency. It changes only the set itself, `docs/landing`, the landing build template,
    tests and the work package. So the captured screens are the screens of the reviewed commit.
  - `pnpm landing:shots --check` on `26d89f3`: "6 shots and 3 clips checked; the kit data is
    invented".
  - `pnpm landing:build` on `26d89f3` reports these totals:
    - light theme: 10 stills, 1180.3 KB;
    - dark theme: 10 stills, 1167.0 KB;
    - largest still: `visual-mapper-light.png`, 198.3 KB;
    - clips: 3, 2243.6 KB in total, at 917.4 KB and 5.5 s, 661.1 KB and 6.6 s, and 665.1 KB and
      3.1 s.

    The manifest checks (`tools/docs-site/test/landing-shots.test.ts`) passed.
  - Each still was opened in both themes against the screen its alt text names, with invented
    data only.
    - `trace`: the trace of `KN-1001.json` with its lineage from `kit-orders.csv`.
    - `visual-mapper`: the Visual tab canvas of the CSV-to-JSON kit mapping, with its nodes and
      the input and output grammar panes. The tab strip and the mapping title are scrolled out of
      the frame.
    - `grammar-tree`: `ZZ_DEMO_ORDER` with its YAML and tree preview.
    - `outbound`: the delivered kit files, each with its status and acknowledgement state.
    - `route-form`: `KIT-CSV-JSON` with its code, name and mode and the start of its inbound leg,
      as its WP-1002b alt text says.
    - `documents-search`: the list filtered by `KN-1001`.

    Each matches its alt text. Each clip matches its caption and steps (see the G9-08 record under
    item 4).
  - The pull request that committed the set is #72.
- **Result**: **Met**. The set comes from `pnpm landing:shots` against the starter kit and
  matches its manifest. It was captured from console code identical to `26d89f3`'s. Every budget
  passes:
  - HTML 16.4 KB (budget 60 KB) and CSS 3.1 KB (budget 20 KB);
  - 10 stills per theme (budget 12), each under 300 KB, with 1180.3 KB and 1167.0 KB per theme
    (budget 2 MB);
  - 3 clips (budget 4), each under 1.5 MB and 20 s, with 2.24 MB in total (budget 5 MB).

  No dependency was added for clips: the lockfile and the `package.json` files are unchanged since
  `fa00024`. CI run 53173046682 passed the capture-list, manifest and workflow checks.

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
- **Result**: Pending: needs the spec owner (G9-09). The automated part is met. The claims
  register, review table, clean-room, invented-data, wording and host checks cited above all passed
  in CI run 53173046682 on `26d89f3` and locally. #72 did not change `docs/landing/claims.yaml`.
  Every review-table row reads None or Fixed, and none is Recorded. The spec owner has not yet read
  the review table.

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
| `table:Admin` | Admin: Yes, Yes, Yes, Yes | `packages/ui/src/roles.ts`, `tools/docs-site/test/landing-content.test.ts` (each Yes and No against the console rules and the section 15 matrix) | None |
| `table:Developer` | Developer: Yes, Yes, Yes, No | `packages/ui/src/roles.ts` (`setChannelSecret`, `manageUsers` and `manageApiKeys` are Admin) | None |
| `table:Operator` | Operator: Yes, Yes, No, No | `packages/ui/src/roles.ts` (`downloadPayload`, `retry`, `resend` are Operator; `editConfig` Developer) | None |
| `table:Viewer` | Viewer: Yes, No, No, No | `packages/ui/src/roles.ts` (`view` only) | None |

## Automated checks on this commit

| Check | Result |
| --- | --- |
| CI on `main` at the gate commit (runbook step G9-01) | Run 53173046682, `push`, conclusion `success`, head `26d89f3`: 35 jobs `success`, and `commit checks` skipped (a push run). The earlier run 53155426029, `push`, conclusion `success`, head `fa00024`: Every job `success`: `verify (tests)`, `verify (heavy)`, `verify (heavy2)`, `verify (codecs)`, `verify (scripts)`, `verify (rest)`, `mapping-graph property`, `osv-scanner`, `web e2e (1/5)` to `(5/5)`, `web e2e`, `web e2e stack`, `local stack`, `stack plan`, `integration tests` and the 18 `integration (…)` jobs. `commit checks` was skipped (a push run, not a PR). |
| Full `verify` locally (typecheck, lint, test with coverage, test:contract, build, license, repo checks) | `turbo run typecheck lint test test:contract build --concurrency=3` with `SPUR_TEST_WORKERS=2` and coverage on, under an 8 GB systemd scope: 120 of 120 tasks successful. 115 were replayed from the turbo cache of the G8 run on the same commit; `@spur/docs-site:test`, the G9 suites among them, ran fresh. Then "License gate passed: 1030 package versions checked." and "Repository checks passed: … workflow guards, … G7 evidence." Exit 0. |
| Clean-checkout builds, determinism, license gate and lockfile (runbook step G9-02) | Fresh `git clone` of the repository, then `git checkout fa00024`, then `pnpm install --frozen-lockfile`. `pnpm docs:build`: 22 of 22 tasks, 0 cached, exit 0; "docs: 54 pages written …; 0 planned pages left out; 2 external links (not fetched)". `pnpm landing:build` (run twice): "landing: 4 files written …; index.html 11.5 KB; styles.css 3.1 KB; assets/how-it-works.svg 3.0 KB (light, dark); light theme: 1 stills, 3.0 KB; dark theme: 1 stills, 3.0 KB; clips (both themes): 0, 0.0 KB; 0 external links (not fetched)". `cmp` of the two manifests: identical. `turbo run build --filter=@spur/web`: 24 of 24, exit 0. `pnpm license:check`: passed, 1030 versions. Lockfile: see item 1. |
| `pnpm test:e2e` (runbook step G9-03) | On `fa00024`: "193 passed (5.5m)"; 0 failed, 0 flaky. On `26d89f3`: `e2e/welcome.spec.ts`, `e2e/landing.spec.ts` and `e2e/landing-ready.spec.ts` gave "24 passed (12.0s)". |
| Landing checks rerun on `26d89f3` | `pnpm landing:shots --check`: passed. `pnpm landing:build` twice: exit 0 both times, manifests identical, budgets passed (see item 5). `@spur/docs-site` tests: 392 passed. `apps/web` landing tests: 32 passed. |
| Served page signed out on a clean local stack (runbook step G9-05, operator, automated browser) | `pnpm stack:reset`, no `.data`, `SPUR_WEB_PORT=3100 pnpm dev` (port 3000 was held by another program on this machine). `pnpm stack:health`: "all 10 services healthy". `curl -sI /welcome/index.html`: `200`, `content-security-policy: default-src 'self'; script-src 'none'; …; frame-ancestors 'none'`, `x-frame-options: DENY`, `x-content-type-options: nosniff`, `referrer-policy: strict-origin-when-cross-origin`, no `set-cookie`. `/welcome` answers `308` to `/welcome/index.html` with the same headers. `curl -sI /`: `307` to `/sign-in?returnTo=%2F`. `curl -sI /t/acme/`: `308` to `/t/acme`, which answers `307` to `/sign-in?returnTo=%2Ft%2Facme`. Each theme in a fresh Chromium context: 4 requests (`/welcome`, `/welcome/index.html`, `/welcome/styles.css`, `/welcome/assets/how-it-works.svg`), all to the console's origin; 0 cookies; 0 scripts; 0 videos. The sign-in page and the guide home each link the landing page once. All 16 distinct guide links on the page return `200`, and each anchor they name exists. |
| Screenshot set regenerated locally from the commit (runbook step G9-04) | Captured locally by `pnpm landing:shots` and committed with its manifest in #72 (manifest commit `22850cc`, whose console code is the same as `26d89f3`'s). This run's own capture attempts on `fa00024` failed twice at the starter kit import step, the defect that WP-1002b fixed. |
| Clip playback in Chromium (runbook step G9-08) | 3 of 3 clips played to the end, muted, started from the keyboard, with no `.webm` loaded before start (see item 4). Firefox and Safari are pending. |

Machine for the local steps: Linux x86_64 (Ubuntu 26.04.1 LTS, kernel 7.0.0), 16 cores, 22 GB
memory, Podman 5.7.0 through its user socket, Node.js 24.22.3, pnpm 10.34.10. Heavy steps ran one
at a time under a systemd scope capped at 8 GB. The stack and the dev servers this run started
were stopped afterwards with `pnpm stack:down`.

### Flakes seen

None among the tests. Two operator notes:

- On `26d89f3`, the first run of `apps/web` `test/landing-route.test.ts` failed one test ("the
  console serves the files the landing build writes, byte for byte"). `apps/web` still held the
  built page from before the merge, with only 3 files. After `turbo run build --filter=@spur/web`
  re-emitted the page, all 32 tests passed. CI builds fresh and passed.
- On `fa00024`, the capture failed twice in the same way at the starter kit import step. That was
  a defect, not a flake, and WP-1002b (#72) fixed it. Separately, the first `pnpm dev` attempt
  stopped with `EADDRINUSE :::3000`, because another program held port 3000. The rerun with
  `SPUR_WEB_PORT=3100` gave the G9-05 result.

## Coverage (section 17 "Test layers": edi-core and grammar 90%, others 80%)

From each package's `coverage/coverage-summary.json` after the local `verify` run on `fa00024`. #72 changed
no package source, only landing tests, the landing build template and assets, and CI run 53173046682
enforced the thresholds on `26d89f3`
(V8, in percent: lines, branches, functions, statements). `vitest.shared.ts` enforces the
thresholds in every run with coverage on.

| Package | Threshold | Lines | Branches | Functions | Statements |
| --- | --- | --- | --- | --- | --- |
| apps/api | 80 | 88.11 | 81.77 | 85.18 | 86.27 |
| apps/cli | 80 | 96.96 | 89.75 | 94.76 | 96.35 |
| apps/indexer | 80 | 95.53 | 89.17 | 93.87 | 94.62 |
| apps/mcp | 80 | 96.63 | 86.59 | 92.00 | 94.29 |
| apps/web | 80 | 98.17 | 90.22 | 98.20 | 96.73 |
| apps/worker | 80 | 88.64 | 86.53 | 87.27 | 88.12 |
| packages/adapters-aws | 80 | 97.09 | 87.51 | 94.87 | 95.95 |
| packages/adapters-local | 80 | 98.41 | 93.18 | 97.10 | 97.73 |
| packages/channels | 80 | 93.10 | 86.43 | 85.85 | 90.90 |
| packages/config-compiler | 80 | 98.46 | 94.73 | 97.43 | 98.39 |
| packages/db | 80 | 87.49 | 81.83 | 88.10 | 87.59 |
| packages/domain | 80 | 97.93 | 96.60 | 92.92 | 97.54 |
| packages/edi-core | 90 | 99.01 | 94.33 | 99.79 | 98.36 |
| packages/edifact-directory | 80 | 99.04 | 93.54 | 100 | 98.62 |
| packages/engine | 80 | 96.98 | 86.02 | 97.27 | 95.58 |
| packages/form-schemas | 80 | 100 | 92.30 | 88.88 | 97.05 |
| packages/grammar | 90 | 99.34 | 94.42 | 100 | 98.47 |
| packages/grammar-packs | 80 | 100 | 100 | 100 | 100 |
| packages/graphql | 80 | 97.21 | 88.18 | 96.45 | 95.36 |
| packages/mapping-graph | 80 | 98.69 | 93.26 | 96.16 | 96.50 |
| packages/mapping-sdk | 80 | 99.29 | 96.09 | 100 | 98.19 |
| packages/ports | 80 | 100 | 100 | 100 | 100 |
| packages/script-runtime | 80 | 99.05 | 94.60 | 97.07 | 98.85 |
| packages/search | 80 | 98.20 | 90.52 | 95.77 | 97.97 |
| packages/starter-kit | 80 | 97.95 | 91.66 | 100 | 98.24 |
| packages/test-fixtures | 80 | 98.86 | 97.01 | 100 | 99.01 |
| packages/tracking | 80 | 98.60 | 95.30 | 97.87 | 98.23 |
| packages/ui | 80 | 96.86 | 88.02 | 97.91 | 95.37 |
| tools/codec-bench | 80 | 99.24 | 92.26 | 98.16 | 98.64 |
| tools/cost-report | 80 | 100 | 81.25 | 100 | 100 |
| tools/docs-site | 80 | 99.57 | 91.02 | 99.57 | 97.94 |
| tools/edifact-importer | 80 | 100 | 95.73 | 100 | 98.98 |
| tools/holdout-runner | 80 | 93.39 | 85.63 | 86.26 | 91.35 |
| tools/load-generator | 80 | 96.46 | 87.20 | 91.82 | 94.97 |
| tools/partner-simulator | 80 | 96.87 | 93.31 | 91.56 | 96.10 |
| tools/repo-checks | 80 | 97.19 | 86.87 | 95.62 | 95.40 |
| tools/script-bench | 80 | 96.59 | 82.89 | 84.09 | 95.54 |
| tools/stack-health | 80 | 99.18 | 88.47 | 95.83 | 97.86 |
| tools/visual-mapping-spike | 80 | 94.46 | 86.95 | 97.82 | 90.90 |

Every package meets its threshold. The landing code is in `tools/docs-site` (the build) and
`apps/web` (the `/welcome` route and the capture lists). `packages/biome` and
`packages/tsconfig` hold configuration only and have no tests.

## Holdout results

None: G9 uses no holdout set (section 17). No holdout scenario was opened for this report.

## Open change requests and questions

Change requests (`specs/cr/`): none open. All 37 CRs are approved.

Questions (`specs/questions/`) with status open: 15, the same 15 as in the G8 report: Q-405,
Q-545, Q-546, Q-840, Q-841, Q-842, Q-843, Q-850, Q-859, Q-861, Q-865, Q-874, Q-922, Q-1050 and
Q-1190. No P10 question is open: Q-1160, Q-1161, Q-1162, Q-1163 and Q-1218 are answered. None of
the 15 blocks a G9 item.

## Open pull requests not merged

| PR | Title | State |
| --- | --- | --- |
| #70 | docs(gates): add G8 report | open, label `factory:gate` (the G8 decision) |
| #64 | feat(infra): make the transfer server optional (WP-844) | open, label `factory:needs-review` |
| #8 | ci: skip test jobs for spec-only changes | draft |
| #7 | ci: skip pr jobs whose turbo tasks match the base | draft |

None of them is a P10 work package or changes a G9 item's evidence.

## What the spec owner needs to do

1. G9-08 (item 4): play each of the 3 clips on `/welcome` in current Safari (it needs a Mac) and
   Firefox. Record whether each played, its length, and any difference from its caption or steps.
   An agent can do Firefox with Playwright once Firefox is installed.
2. G9-07 (item 4): do a screen reader pass on `/welcome` (NVDA, JAWS, VoiceOver or Orca). Record
   the screen reader, the browser and the operating system, the headings and landmarks as they are
   announced, and anything missing or unclear, including how each clip and its steps are read.
   Optionally, repeat G9-06 by hand at the same time (Tab and Shift+Tab in both themes, then
   reduced motion).
3. G9-09 (item 6): read the review table, open at least ten rows next to the cited code or test,
   and record the rows you sampled under item 6.
4. Then merge this PR to approve G9, or leave it open.

## Follow-ups

The capture defect found by this run's first attempts (the starter kit import submitted before
the page hydrated under `next dev`) was fixed by WP-1002b in #72. No new follow-up. Two small
observations go to the spec owner, not the backlog:

- the `visual-mapper` still shows the canvas but not the tab strip or the mapping title;
- in the `edit-mapping` clip, the canvas nodes are small at 1024 by 640.

Both match their alt text and steps.

One note for the report check: `tools/docs-site/test/g9-report.test.ts` required every Result
field to be empty, which a filled report can never pass. This PR changes that one test so the
emptiness rule applies only while the report is still the template ("Prepared by: (station)").
Once the report is filled in, the test requires every Result to begin with **Met**, **Not met**
or "Pending: needs the spec owner".
