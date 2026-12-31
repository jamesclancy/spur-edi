# WP-918: "New grammar" with UN/EDIFACT directory import in the console
Phase: P9 · Packages: apps/web (new grammar dialog: EDIFACT import option, message picker, result step; e2e journey) · Depends on: WP-916, WP-917, WP-920, WP-825, WP-510, WP-516
Requirements: REQ-WEB-011, REQ-WEB-004, REQ-WEB-007, REQ-GRM-011, REQ-GRM-021, REQ-CL-001, REQ-CL-002; Q-1095, Q-1103, Q-1117, Q-1125 (decision); P7 backlog entries of 2026-12-31, moved to P9

## Goal
A Developer or Admin opens "New grammar", picks "Import a UN/EDIFACT directory", selects the zip they
downloaded from UNECE, and chooses a message type. The console then saves a validated grammar draft
for that message, and the code lists it uses, in that tenant only, and opens the grammar editor. The
file never leaves the browser.

## Inputs
WP-917's reader and WP-920's discovery results (needs files, choose, checksum report); WP-916's code-list saver; the "New grammar" dialog and `saveGrammarDraft` (WP-825);
the grammar editor and publish (WP-510, WP-516); Q-1095 (directory content is user data, kept in the
tenant that imports it and never shared across the platform).

## Deliverables
1. An "Import a UN/EDIFACT directory" option in the dialog, beside blank, copy and X12 import, for
   Developer and Admin only.
2. File picking with the reader's progress and refusals. When discovery is missing a role, a prompt to
   add files that names the roles and archives it reports (for D.01B, the D.96A service files, Q-1117).
   When a choice is ambiguous, a step to choose among the candidates it lists. A checksum mismatch or
   an unknown release is shown as a notice, not a refusal (WP-920).
3. A message picker that can be searched. Skipped messages are shown with their reason and cannot be
   picked.
4. Saving: the grammar draft through `saveGrammarDraft` for the chosen message type, as the tenant's
   grammar and never a shared one; then the code lists it uses through WP-916, with keep, replace or
   skip for code lists that exist. On a duplicate message type and version, the dialog says so and
   offers to open the existing grammar.
5. A Playwright journey with an invented directory zip built at test time. The journey imports a
   message, saves its code lists, opens the editor, and parses an invented sample. An axe check runs on
   the dialog.

## Acceptance criteria
- [ ] AC1 Importing the invented fixture saves a grammar draft that passes the grammar schema
  validation and the loader, and saves its code lists. The editor's parse-sample accepts an invented
  message built for that grammar (journey; REQ-GRM-011, REQ-CL-002).
- [ ] AC2 The draft and code lists belong to the importing tenant only, and another tenant does not
  see them (API test through the existing cross-tenant suite; Q-1095).
- [ ] AC3 Skipped messages cannot be picked and show their missing segments (Q-1117).
- [ ] AC3b The add-files prompt and the choose step work from the keyboard. A fixture missing its
  service files, then given them as a second file, imports (component test; WP-920).
- [ ] AC4 Viewers and Operators do not see the option (REQ-WEB-004). The dialog can be used fully from
  the keyboard, and axe finds no serious issue in either theme (REQ-WEB-007).
- [ ] AC5 No request carries the zip or its members. A test checks the outgoing requests: only the
  grammar and code-list mutations, with the chosen message's content.
- [ ] AC6 No UNECE file or text is committed. The journey's fixture is built from invented text
  (Q-1095).
- [ ] AC7 It needs no change to `apps/api/schema.graphql` or `packages/db/schema`. If one is needed, the
  builder writes a CR and stops.

## Test plan
Component tests for the dialog states; one Playwright journey with axe.

## Out of scope
A platform-wide shared import (it would reopen Q-1095); deciding members or layout outside WP-920's
discovery; server-side import.

## Frozen contracts
None expected; a needed change goes to a CR.

## Size
About 800 to 1,200 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
