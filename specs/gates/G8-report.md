# Gate G8 report: user documentation and starter kit (P9)

Prepared by: (station) · Date: (date) · Commit: `(sha)` (origin/main, after #(pr))
Spec refs: section 17 "Phase gates" G8 items 1 to 9; section 18 P9 (WP-901 to WP-924b, WP-1001,
WP-1002); P9 backlog entry 1; ADR-012; Q-1092; Q-1095; Q-1123; Q-1124; Q-1125;
`docs/runbooks/g8-verification.md`

The gatekeeper decides. You approve Gate G8 by merging the pull request of the gate-report run
that fills in this template, not the pull request that adds the template (WP-911).

This is the template WP-911 delivers. A gate-report run fills each **Result** field, the
recommendation and the automated checks, and leaves every evidence line in place. Each evidence
item names a test file in backticks, then `›` and the title of a test or describe declaration in
double quotes, or names a runbook step (`G8-nn`). `tools/docs-site/test/g8-report.test.ts` (in
`pnpm verify`) fails when an item has none, a cited test is gone or skipped, a cited step is not in
the runbook, or a guide page is missing from the accuracy review. The items are the proof the gate
asks for, not every test: search the repository for the work package or requirement id to see the
rest.

Result values: **Met** or **Not met**. G8 releases nothing: whatever the result, no page calls
the product released or production-ready (Q-1092).

## Recommendation: (GO / NO-GO)

(One paragraph: which items are met, which are not, what approving accepts.)

## Pass conditions (section 17, G8)

### Item 1: the guide builds from a clean checkout, with the link check, license and osv gates

- `tools/docs-site/test/site.test.ts` › "WP-901 AC1 renders every page in nav.yaml with no problems"
- `tools/docs-site/test/site.test.ts` › "WP-901 AC1 two builds of the same commit are byte-identical (CLI, written to disk)"
- `tools/docs-site/test/site.test.ts` › "WP-901 AC2 a broken relative link fails the build with file, line and target"
- `tools/docs-site/test/site.test.ts` › "WP-901 AC2 a missing anchor fails the build with file, line and target"
- `tools/docs-site/test/site.test.ts` › "WP-901 AC4 marked is the one new dependency, exactly pinned, with no dependencies of its own"
- `tools/repo-checks/test/license-check.test.ts` › "REQ-SEC-010 license gate rejects GPL-3.0 dev dependency and names package and license"
- Clean checkout, `pnpm docs:build` and `pnpm license:check`: runbook step G8-02.
- osv gate on the commit: runbook step G8-01 (`osv-scanner` job).
- **Result**:

### Item 2: the generated reference is current and complete

- `tools/docs-site/test/reference.test.ts` › "WP-903 deliverable 4 the committed reference pages match the schemas"
- `tools/docs-site/test/reference.test.ts` › "WP-903 AC3 changing one field description fails the staleness check with the file and the command"
- `tools/docs-site/test/reference.test.ts` › "WP-903 AC1 REQ-WEB-009 every registered type and direction has a section, and every section a registered type"
- `tools/docs-site/test/reference.test.ts` › "WP-903 AC2 REQ-ENV-005 REQ-ENG-007 every envelope variant and every error code has a section and anchor"
- `tools/docs-site/test/reference.test.ts` › "WP-903 AC5 REQ-CH-004 no page shows a secret value or a default for a secret field"
- **Result**:

### Item 3: console help links, the guide under /docs, accessibility

- `apps/web/test/help-links.test.ts` › "WP-910 AC1 every link map target exists as a page and anchor of the built site"
- `apps/web/test/help-links.test.ts` › "WP-910 AC1 a deliberately wrong anchor or page fails the check"
- `apps/web/test/help-links.test.ts` › "WP-910 AC2 every section 14 screen has a guide page in the map"
- `apps/web/test/help-links.test.ts` › "WP-910 AC3 REQ-ENG-007 error links go to the code entry; unknown codes to the list"
- `apps/web/test/docs-route.test.ts` › "WP-910 AC4 REQ-WEB-002 no served page has a script, an inline style or an event handler"
- `apps/web/test/docs-route.test.ts` › "WP-910 AC4 REQ-WEB-002 proxy.ts lets /docs through signed out with the console security headers"
- `apps/web/e2e/docs.spec.ts` › "WP-910 AC4 REQ-WEB-002 /docs loads signed out with the security headers and runs no script"
- `apps/web/e2e/docs.spec.ts` › "WP-910 AC5 REQ-WEB-007 three guide pages have no serious axe issue in the ${colorScheme} theme"
- `apps/web/e2e/docs.spec.ts` › "WP-910 AC2 AC3 AC5 help links from the Channels screen land on the guide page and the reference anchor"
- Console e2e run on the commit: runbook step G8-03.
- **Result**:

### Item 4: executable documentation and topic coverage

Getting started, cookbook, envelopes, filename templates, webhook verifier, EDIFACT walkthrough:

- `apps/web/e2e/journeys/12-getting-started.spec.ts` › "WP-904 AC1 AC2 @e2e-stack @getting-started: the tutorial, step by step, in under 15 minutes"
- `apps/web/test/getting-started-page.test.ts` › "WP-904 AC1 has every step the journey performs, in its order, each with a table"
- `tools/docs-site/test/cookbook.test.ts` › "WP-907 AC3 each recipe of deliverable 2 exists with a passing and an edge case"
- `tools/docs-site/test/cookbook.test.ts` › "WP-907 AC1 REQ-SCR-001 every recipe type-checks strictly against packages/mapping-sdk/index.d.ts"
- `tools/docs-site/test/cookbook.test.ts` › "WP-907 AC2 the code on each recipe page is the recipe file, unchanged"
- `tools/docs-site/test/envelopes.test.ts` › "WP-906 AC1 REQ-ENV-001 REQ-ENV-005 the X12 example equals writeX12Interchange output for its profile"
- `tools/docs-site/test/envelopes.test.ts` › "WP-906 AC1 REQ-ENV-002 REQ-ENV-005 the EDIFACT example equals writeEdifactInterchange output for its profile"
- `tools/docs-site/test/channels.test.ts` › "WP-905 AC2 REQ-CH-001 every example renders to the printed result through renderFilename"
- `tools/docs-site/test/integrate.test.ts` › "WP-913 AC1 REQ-SEC-017 the verifier accepts a delivery signed by the real signer"
- `tools/docs-site/test/integrate.test.ts` › "WP-913 AC1 REQ-SEC-017 it rejects a changed body, a wrong secret and a missing header"
- `tools/docs-site/test/edifact-walkthrough.int.test.ts` › "WP-919 AC1 REQ-GRM-011 REQ-GRM-021 REQ-CL-002 from the invented directory to the delivered JSON order, as the page prints it"
- `tools/docs-site/test/grammars.test.ts` › "WP-919 AC1 REQ-GRM-011 the import command generates the pack and prints what the page prints"

The guide tied to the CLI usage, the bundle file list, the onboarding steps, the role rules and the
MCP manifest:

- `tools/docs-site/test/promotion-onboarding.test.ts` › "WP-908 AC1 the CLI usage block equals CONFIG_USAGE from apps/cli"
- `tools/docs-site/test/promotion-onboarding.test.ts` › "WP-908 AC1 the bundle file list equals BUNDLE_FILES, in archive order"
- `tools/docs-site/test/promotion-onboarding.test.ts` › "WP-908 AC2 REQ-WEB-012 the guided flow steps are the flow labels in its fixed order"
- `tools/docs-site/test/access.test.ts` › "WP-912 AC1 REQ-WEB-004 each row equals the role rules the console uses"
- `tools/docs-site/test/mcp.test.ts` › "WP-914 AC1 REQ-MCP-004 the page lists every tool the server offers, once"
- `tools/docs-site/test/mcp.test.ts` › "WP-914 AC1 REQ-MCP-004 the resource table equals the server resources and their lowest role"

Topics (P9 backlog entry 1 plus onboarding, access, webhooks, the synchronous API, the MCP server
and getting grammars, Q-1124):

- `tools/docs-site/test/site.test.ts` › "WP-901 deliverable 7 nav.yaml has the planned P9 sections; WP-901b placeholders are marked planned"
- `tools/docs-site/test/grammars.test.ts` › "WP-919 AC6 the three pages are published, with no build problem"
- `tools/docs-site/test/mcp.test.ts` › "WP-914 AC5 the page is published, links to it are real, and the link check passes"
- The accuracy review below lists a page per topic; stack journeys and integration runs on the
  commit: runbook steps G8-03 and G8-04.
- **Result**:

### Item 5: the starter kit

- `packages/starter-kit/test/import.int.test.ts` › "WP-909 AC1 AC2 REQ-PRT-010 into an empty tenant: only creates, apply succeeds, every sample gives its expected output"
- `packages/starter-kit/test/import.int.test.ts` › "WP-909 AC3 into the tenant holding the dev seed: no deletes, no change to any seed item"
- `packages/starter-kit/test/build.test.ts` › "WP-909 AC4 two builds give byte-identical archives"
- `packages/starter-kit/test/build.test.ts` › "WP-909 AC4 every entity passes the strict bundle import schemas"
- `packages/starter-kit/test/mappings.test.ts` › "WP-909 AC5 every kit mapping but the one to X12 has a test case with an expected output"
- `tools/docs-site/test/starter-kit-page.test.ts` › "WP-911 AC2 each route row names the kit route, its inbound folder, samples and results"
- Integration run on the commit: runbook step G8-04.
- **Result**:

### Item 6: a person new to Spur reaches a delivered file within 15 minutes

- Clean local stack: runbook step G8-05.
- Timed walkthrough: runbook step G8-06.
- The same steps, automated: `apps/web/e2e/journeys/12-getting-started.spec.ts` › "WP-904 AC1 AC2 @e2e-stack @getting-started: the tutorial, step by step, in under 15 minutes"
- Record (placeholder: filled from G8-06: commit, machine, start and stop times, elapsed minutes,
  time per step, where the new user stopped and why, errors, whether the file matched)
- **Result**:

### Item 7: the console UN/EDIFACT directory import

Goldens and the D96A fingerprint unchanged; layout and release detected with no release table:

- `tools/edifact-importer/test/generate.test.ts` › "WP-111 REQ-GRM-011 snapshot of the generated ZZTEST grammar"
- `tools/edifact-importer/test/generate.test.ts` › "WP-920 AC7 Q-1144 the D96A fixture manifest is byte-identical to the one before discovery"
- `tools/edifact-importer/test/generate.test.ts` › "Q-1095 regeneration compares the manifest with the release fingerprint"
- `packages/edifact-directory/test/discover.test.ts` › "WP-920 AC1 REQ-GRM-011 an invented release D.99Z that no table knows is found and generated"
- `apps/web/test/edifact-directory-reader.test.ts` › "WP-917 AC1 REQ-GRM-021 an invented release no table knows is read"
- `apps/web/test/edifact-directory-reader.test.ts` › "WP-917 AC1b no reader module imports RELEASES or names a release, archive or member"

Missing, ambiguous and mismatched inputs refused with what was found and what is missing:

- `packages/edifact-directory/test/discover.test.ts` › "WP-920 AC2 a role with no candidate or several is refused with a typed error"
- `packages/edifact-directory/test/discover.test.ts` › "WP-920 AC3 a message file whose own version or release differs from its suffix refuses"
- `apps/web/test/edifact-directory-reader.test.ts` › "WP-917 AC1 a release missing its segment directory needs it, by role"
- `apps/web/test/edifact-directory-reader.test.ts` › "WP-917 AC1b two different message files of one name are refused, not chosen"

Service segments only from the input, with their origin in the manifest:

- `packages/edifact-directory/test/discover.test.ts` › "WP-920 AC4 service segments come from the input only"
- `packages/edifact-directory/test/discover.test.ts` › "WP-920 AC4 added D.96A-style members are taken and recorded with their sources"

One tenant only, nothing uploaded:

- `apps/api/test/grammars-code-lists.int.test.ts` › "WP-918 AC2 Q-1095 the draft and code lists saved in acme are not seen by globex"
- `apps/web/test/edifact-directory-worker.test.ts` › "WP-917 AC4 REQ-WEB-011 a read and a build call neither fetch nor XMLHttpRequest"
- `apps/web/e2e/journeys/13-edifact-import.spec.ts` › "WP-918 AC1 @e2e-stack @edifact-import-journey: import a directory message, save its code lists, parse a sample"

Zip limits, path traversal and `.EXE` members:

- `apps/web/test/edifact-directory-reader.test.ts` › "WP-917 AC3 REQ-CON-003 a ratio bomb is refused from its declared sizes"
- `apps/web/test/edifact-directory-reader.test.ts` › "WP-917 AC3 nesting deeper than the limit is refused before the inner zip is inflated"
- `apps/web/test/edifact-directory-reader.test.ts` › "WP-917 AC3 too many entries is refused before the central directory is read"
- `apps/web/test/edifact-directory-reader.test.ts` › "WP-917 AC3 REQ-CON-003 a `../` name is ignored, never unpacked, and reported"
- `apps/web/test/edifact-directory-reader.test.ts` › "WP-917 AC2 an .EXE member holding zip data is read"
- `apps/web/test/edifact-directory-reader.test.ts` › "WP-917 AC2 Q-1138 the download’s PKUNZIP.EXE is passed over unread"

`fflate` passes the license gate in the console: runbook step G8-02 (`pnpm license:check`).
Stack journey and integration run on the commit: runbook steps G8-03 and G8-04.

- **Result**:

### Item 8: clean room and accuracy

- `tools/docs-site/test/clean-room.test.ts` › "WP-911 AC3 G8 item 8 the clean-room scan passes on the repository"
- `tools/docs-site/test/clean-room.test.ts` › "WP-911 AC3 ADR-012 an X12 ST segment with a transaction set id other than the invented one fails"
- `tools/docs-site/test/clean-room.test.ts` › "WP-911 AC3 a host name outside RFC 2606 fails, in a URL, an email, a setting or bare"
- `tools/docs-site/test/clean-room.test.ts` › "WP-911 AC3 Q-1092 a release-status phrase fails"
- `tools/docs-site/test/clean-room.test.ts` › "WP-911 AC2 no written page cites a requirement id, a spec section or a build phase"
- `packages/starter-kit/test/build.test.ts` › "WP-909 AC6 ADR-012 the only X12 transaction set is the invented ZZ_DEMO_ORDER (ST01 ZZ1)"
- `packages/starter-kit/test/build.test.ts` › "WP-909 AC6 Q-1125 Q-1095 no EDIFACT grammar, code list, code value or message"
- `tools/docs-site/test/grammars.test.ts` › "WP-919 AC4 the walkthrough files hold no UNECE text: only the invented message and fixtures"
- `tools/docs-site/test/envelopes.test.ts` › "WP-906 AC4 ADR-012 Q-1095 Q-1125 no transaction set or CONTRL segment layout appears"
- `apps/web/test/getting-started-page.test.ts` › "WP-904 AC4 nothing calls the product released, v1.0 or production-ready (Q-1092)"
- `tools/docs-site/test/g8-report.test.ts` › "WP-911 AC2 every page of nav.yaml and the home page has a row, and no row names another page"
- `tools/docs-site/test/g8-report.test.ts` › "WP-911 AC2 each contradiction is fixed or recorded"
- Accuracy review read by the spec owner: runbook step G8-08.
- **Result**:

### Item 9: visual mapper drag and drop

Properties (1,000 cases in CI, 100,000 nightly):

- `packages/mapping-graph/test/property.test.ts` › "WP-921 AC4 a drag to any offered place changes no text but the order, and no behaviour"
- `packages/mapping-graph/test/property.test.ts` › "WP-922 AC5 a drop on a mapped field changes only the target field"
- `packages/mapping-graph/test/property.test.ts` › "WP-923 AC5 a palette drop changes only the target step"
- `packages/mapping-graph/test/property.test.ts` › "WP-924 AC3 the layout block never changes compilation or behaviour"
- Nightly run at 100,000 cases: runbook step G8-07; the CI run at 1,000 cases: runbook step G8-01
  (`mapping-graph property` job).

A drop on a mapped field asks first (Q-1171); the layout block (Q-1170):

- `apps/web/test/mapping-canvas-drop-mapped.test.tsx` › "WP-922 AC1 REQ-WEB-024 a drop asks first; Cancel leaves the draft byte-identical and focus on the drop target"
- `apps/web/test/mapping-studio-visual.test.tsx` › "WP-924b AC2 with a block, saving from the Visual tab without a move gives no diff"
- `apps/web/test/mapping-studio-visual.test.tsx` › "WP-924b AC1 REQ-WEB-025 REQ-SCR-011 a nudge changes only the block, marks the draft unsaved, shows in the diff and saving runs the tests"
- `apps/web/test/mapping-canvas-layout-lib.test.ts` › "WP-924b AC4 the warning says the layout is ignored and why, and what rewrites it"

Keyboard and single-pointer alternatives, announcements, axe, Viewers:

- `apps/web/test/mapping-canvas-moves.test.tsx` › "WP-921 AC5 single-pointer and keyboard alternatives, announced"
- `apps/web/test/mapping-canvas-palette.test.tsx` › "WP-923 AC6 REQ-WEB-007 WCAG 2.5.7 keyboard only: Insert…, Enter on a focused output field, choose the input, Insert"
- `apps/web/test/mapping-canvas-layout-lib.test.ts` › "WP-924b AC5 WCAG 2.5.7 a nudge moves the node one grid step from where it is"
- `apps/web/test/mapping-canvas-layout.test.tsx` › "WP-924b AC5 each nudge is announced once"
- `apps/web/test/mapping-canvas-moves.test.tsx` › "WP-921 AC6 REQ-WEB-007 axe finds no serious issue with a drag in progress or the menu open"
- `apps/web/test/mapping-canvas-drop-mapped.test.tsx` › "WP-922 AC8 REQ-WEB-007 axe finds no serious issue with the dialog open"
- `apps/web/test/mapping-canvas-palette.test.tsx` › "WP-923 AC7 REQ-WEB-007 axe finds no serious issue with the palette, place mode and the form open"
- `apps/web/test/mapping-canvas-layout.test.tsx` › "WP-924b AC4 the warning shows above the canvas with the computed layout, announced once"
- The layout controls under axe: the WP-924b AC7 axe test in `apps/web/test/mapping-canvas-layout.test.tsx`
  (its title quotes the control name, so the evidence format cannot cite it).
- `apps/web/test/mapping-canvas-moves.test.tsx` › "WP-921 deliverable 6 viewers get no drag"
- `apps/web/test/mapping-canvas-drop-mapped.test.tsx` › "WP-922 AC8 REQ-WEB-004 a viewer gets no drop and no dialog"
- `apps/web/test/mapping-canvas-palette.test.tsx` › "WP-923 AC7 REQ-WEB-004 a viewer sees no palette"
- `apps/web/test/mapping-canvas-layout.test.tsx` › "WP-924b AC6 REQ-WEB-004 a viewer sees the stored layout and gets no drag, nudge or Reset"

Playwright journeys for each drag:

- The reorder journey: the WP-921 AC6 AC7 test in `apps/web/e2e/journeys/10-visual-mapper.spec.ts` (its title
  quotes the menu name, so the evidence format cannot cite it).
- `apps/web/e2e/journeys/10-visual-mapper.spec.ts` › "WP-922 AC8 @e2e-stack journey: replace and combine a mapped field by drop and by form; cancel changes nothing"
- `apps/web/e2e/journeys/10-visual-mapper.spec.ts` › "WP-923 AC7 @e2e-stack journey: insert functions from the palette by drag and by place mode"
- `apps/web/e2e/journeys/10-visual-mapper.spec.ts` › "WP-924b AC7 @e2e-stack journey: move a node by drag and by keyboard, publish the layout, reset it"
- Stack journeys run on the commit: runbook step G8-03.
- **Result**:

## Accuracy review

Each guide page was read against the code and its tests, not only the spec (P9 backlog entry 1,
WP-911 deliverable 1). "Claims checked" names the behavioural claims; "Test or code" is what they
were checked against. A contradiction is **Fixed** in the guide when the code is right, or
**Recorded** with a P9 backlog follow-up when the code, or text generated from it, is wrong. Pages
are relative to `docs/guide/`.

| Page | Claims checked | Test or code | Contradictions |
| --- | --- | --- | --- |
| `index.md` | Audience; one link per section, each resolving | `tools/docs-site/test/site.test.ts`, `tools/docs-site/test/planned.test.ts` | None |
| `concepts.md` | Role table and inheritance; rule scores 8, 4, 2, 1 and the tie refusal; publish blocked by failing cases unless an Admin overrides with a reason; editypes; artifact stages; archived versus inactive; the newer features list | `packages/ui/src/roles.ts`, `packages/engine/src/rules/score.ts`, `packages/graphql/src/schema/mappings.ts`, `tools/docs-site/test/access.test.ts`, `tools/docs-site/test/mcp.test.ts` | Fixed: a heading named a build phase and the glossary cited a spec section; both reworded for readers |
| `getting-started.md` | Every step, screen, field and value; the stack the page starts; the delivered file equals the test case output; under 15 minutes | `apps/web/e2e/journeys/12-getting-started.spec.ts`, `apps/web/test/getting-started-page.test.ts`, `apps/worker/src/cli/dev.ts` | None |
| `channels/index.md` | Common behaviour; filename template tokens, examples and refusals; local twins; refused destination ranges | `tools/docs-site/test/channels.test.ts`, `packages/channels/src/destination/ranges.ts` | None |
| `channels/s3.md` | Settings examples valid per direction; reference anchors; secrets named | `tools/docs-site/test/channels.test.ts` | None |
| `channels/localdir.md` | Settings examples; local-only runtime; reference anchors | `tools/docs-site/test/channels.test.ts` | None |
| `channels/sftp.md` | Settings examples; host key and secrets; reference anchors | `tools/docs-site/test/channels.test.ts` | None |
| `channels/ftp.md` | Settings examples for `ftp` and `ftps`; secrets; reference anchors | `tools/docs-site/test/channels.test.ts` | None |
| `channels/http.md` | `http-in` and `http-out` settings; `https` under runtime `aws`; `CONFIG_INVALID` refusals | `tools/docs-site/test/channels.test.ts` | None |
| `channels/mail.md` | `smtp`, `imap`, `pop3` and `ses-in` settings; secrets; reference anchors | `tools/docs-site/test/channels.test.ts` | None |
| `channels/as2.md` | Settings; certificates as secrets; MDN handling | `tools/docs-site/test/channels.test.ts` | None |
| `channels/database.md` | Settings; connection secret; reference anchors | `tools/docs-site/test/channels.test.ts` | None |
| `envelopes.md` | X12 and EDIFACT examples equal the writers' output; profile layering; counter keys and limits; derived GS01; merge caps and window | `tools/docs-site/test/envelopes.test.ts` | Fixed: requirement ids and a spec section reference removed from the published text |
| `acknowledgements.md` | What Spur generates; partner acknowledgement attribute; when `ack_due_at` is set; unmatched acknowledgements; MDNs | `tools/docs-site/test/envelopes.test.ts` | Fixed: requirement ids removed from the published text |
| `mappings/index.md` | Sandbox limits equal the runtime constants; links to every recipe and the canvas | `tools/docs-site/test/cookbook.test.ts` | None |
| `mappings/visual.md` | Drop on a mapped field, palette, reordering, layout block, keyboard table; who can edit | `apps/web/test/mapping-canvas-moves-lib.test.ts`, `apps/web/test/mapping-canvas-layout-lib.test.ts`, `packages/ui/src/roles.ts`, `apps/web/src/components/mappings/mapping-studio.tsx` | Fixed: the page said only Viewers get no edits; Operators are read-only too (`editMapping` needs Developer), and an older version is read-only for everyone |
| `mappings/recipes/header-and-lines/index.md` | Recipe code is the file; strict type check; cases pass | `tools/docs-site/test/cookbook.test.ts` | None |
| `mappings/recipes/required-and-defaults/index.md` | Recipe code is the file; strict type check; cases pass | `tools/docs-site/test/cookbook.test.ts` | None |
| `mappings/recipes/dates-and-decimals/index.md` | Recipe code is the file; strict type check; cases pass | `tools/docs-site/test/cookbook.test.ts` | None |
| `mappings/recipes/code-lists/index.md` | Recipe code is the file; strict type check; cases pass | `tools/docs-site/test/cookbook.test.ts` | None |
| `mappings/recipes/counters/index.md` | Recipe code is the file; strict type check; cases pass | `tools/docs-site/test/cookbook.test.ts` | None |
| `mappings/recipes/state-store/index.md` | Recipe code is the file; strict type check; cases pass | `tools/docs-site/test/cookbook.test.ts` | None |
| `mappings/recipes/split-by-partner/index.md` | Routing cases give that partner, reference and chain | `tools/docs-site/test/cookbook.test.ts` | None |
| `mappings/recipes/skip-and-fail/index.md` | Recipe code is the file; strict type check; cases pass | `tools/docs-site/test/cookbook.test.ts` | None |
| `mappings/recipes/chaining/index.md` | Chained output and its routing case | `tools/docs-site/test/cookbook.test.ts` | None |
| `mappings/recipes/lib-and-hooks/index.md` | Hook scripts return what each case expects | `tools/docs-site/test/cookbook.test.ts` | None |
| `grammars/index.md` | Samples, tenant and shared grammars, versions, overlays, code lists | `tools/docs-site/test/grammars.test.ts` | None |
| `grammars/x12.md` | Template imports with `spur grammar import-x12`; exit codes; dialog labels; only the invented set | `tools/docs-site/test/grammars.test.ts` | None |
| `grammars/edifact.md` | Importer commands and output; pack lookup order; dialog steps and roles; walkthrough to the delivered order | `tools/docs-site/test/grammars.test.ts`, `tools/docs-site/test/edifact-walkthrough.int.test.ts` | None |
| `promotion.md` | CLI usage; bundle file list and order; no secrets in bundles; diff hash, ambiguity check, exit codes | `tools/docs-site/test/promotion-onboarding.test.ts` | None |
| `onboarding.md` | Guided flow steps in order; clone copies no secret; go-live items; archive and restore | `tools/docs-site/test/promotion-onboarding.test.ts` | None |
| `starter-kit.md` | Item codes and counts; routes, folders, samples and results; folder root; build output; rule scores; Admin-only import | `tools/docs-site/test/starter-kit-page.test.ts`, `packages/starter-kit/test/build.test.ts`, `packages/graphql/src/schema/admin.ts` | Fixed: the rules row said one rule per message type; the kit has one per format of `kit_order_v1` (six rules in all) |
| `admin/access.md` | Role table equals the console rules; invitations; role changes; removal and keys; scopes; API keys; rate limits | `tools/docs-site/test/access.test.ts` | None |
| `admin/sign-in.md` | Tenant provider, TXT record, MFA policy | `tools/docs-site/test/access.test.ts` | None |
| `integrate/webhooks.md` | Verifier against the real signer; event schema; limits | `tools/docs-site/test/integrate.test.ts` | None |
| `integrate/sync-api.md` | Request and answer schemas; limits; roles; nothing kept | `tools/docs-site/test/integrate.test.ts` | None |
| `integrate/mcp.md` | Tools and resources equal the server; payload access; hosted settings; limits | `tools/docs-site/test/mcp.test.ts` | None |
| `reference/index.md` | Links to every generated page | `tools/docs-site/test/reference.test.ts` | None |
| `reference/channels/as2.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/database.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/ftp.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/ftps.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/http-in.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/http-out.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/imap.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/localdir.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/pop3.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/s3.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/ses-in.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | None |
| `reference/channels/sftp.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/channels/smtp.md` | Generated from the settings schema; current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/envelopes.md` | Every envelope variant; generated and current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/partner-attributes.md` | Every partner attribute; generated and current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from schema descriptions cites requirement ids; P9 backlog "Generated reference pages cite requirement ids" |
| `reference/errors.md` | Every error code with its severity and help; generated and current | `tools/docs-site/test/reference.test.ts` | Recorded: text generated from the error catalogue cites a requirement id; P9 backlog "Generated reference pages cite requirement ids" |

## Automated checks on this commit

| Check | Result |
| --- | --- |
| CI on `main` at the gate commit (runbook step G8-01) | (run id; each job and its conclusion) |
| Clean-checkout `pnpm docs:build` and `pnpm license:check` (runbook step G8-02) | |
| `pnpm test:e2e:stack` and `pnpm test:e2e` (runbook step G8-03) | |
| Starter kit, walkthrough and tenant integration tests (runbook step G8-04) | |
| Nightly property run (runbook step G8-07) | |

### Flakes seen

(Each failure re-run alone, with the result.)

## Follow-ups

(New follow-ups found while measuring; they go in the P9 backlog follow-ups.)
