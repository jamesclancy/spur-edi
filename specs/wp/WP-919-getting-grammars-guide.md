# WP-919: Getting grammars: samples, X12 definitions, and a UN/EDIFACT walkthrough
Phase: P9 · Packages: docs/guide/grammars (index.md, x12.md, edifact.md), tools/docs-site (an executable walkthrough test over invented fixtures) · Depends on: WP-901, WP-903, WP-904, WP-907, WP-111, WP-205, WP-510, WP-516, WP-523, WP-824, WP-825, WP-826, WP-915, WP-916, WP-917, WP-918, WP-920
Requirements: REQ-GRM-011, REQ-GRM-012, REQ-GRM-015 to REQ-GRM-017, REQ-GRM-020, REQ-GRM-021, REQ-CL-001, REQ-CL-002, REQ-WEB-011, REQ-PRT-010; ADR-012; Q-1095, Q-1103, Q-1117; Q-1124 and Q-1125 (decisions: add the topic and an EDIFACT walkthrough)

## Goal
A developer learns where grammars come from and follows a task-based walkthrough. It takes them from
"I need a real UN/EDIFACT message type" to an inbound EDIFACT message translated through a mapping and
delivered. Spur ships no directory content (Q-1095), so the walkthrough tells the reader which real
files to supply. Every example uses an invented message or the repository's invented fixtures. The
same goes for X12, from the reader's own definitions (ADR-012).

## Inputs
REQ-GRM-011, REQ-GRM-020 and REQ-GRM-021; the importer and its CLI (`fetch-import`, `import`; WP-826);
`SPUR_EDIFACT_PACKS` and the pack lookup order (`packages/grammar-packs/src/directory-packs.ts`,
`apps/cli/src/packs.ts`); the console EDIFACT import (WP-918) and code-list saving (WP-916);
WP-920's discovery: roles, refusals, adding service files, the checksum report;
`spur grammar import-x12` and the console X12 import (WP-824, WP-825); the grammar editor, overlays and
publish (WP-510, WP-516); `spur mapping test` (WP-205); the invented importer fixtures (ZZTEST).

## Deliverables
1. `docs/guide/grammars/index.md`:
   - the samples, and what they are for;
   - tenant grammars versus shared packs;
   - drafts, versions and publishing;
   - overlays for a partner's variant (`extends`) and grammar documentation (REQ-GRM-015 to
     REQ-GRM-017);
   - code lists that grammars check against (REQ-CL-002).
2. `docs/guide/grammars/x12.md`: the customer-supplied template (REQ-GRM-012), `spur grammar import-x12`
   and its exit codes, the console import, and saving the template's code lists (WP-916). Examples use
   the invented `ZZ_DEMO_ORDER` only.
3. `docs/guide/grammars/edifact.md`, the walkthrough the spec owner asked for:
   1. **Get a directory pack.** Download the release from UNECE yourself. The page explains the
      files Spur looks for (WP-920): the segment, composite, element and message directories, code
      lists, syntax rules and service code list, in either naming style. It explains the refusals for
      a missing or ambiguous file, and how to add the service files a release lacks, with D.01B and
      D.96A's `PART4_D.ZIP` and `UNSL.ZIP` as the example (Q-1117).
      - CLI path: generate the pack with `fetch-import`, or with `import` from files already
        downloaded. Say where the output goes, how `SPUR_EDIFACT_PACKS` adds a folder, and the lookup
        order (the package's own folder first, then the variable's).
      - Browser path: the console's "Import a UN/EDIFACT directory" (WP-918), which never uploads the
        file.
      - Why nothing is shipped (Q-1095), and messages listed as `skipped`.
   2. **Make the grammar available to the tenant.**
      - Browser path: the import saves the draft and its code lists in the tenant.
      - CLI path: bring the generated grammar and its code lists into the tenant, then check and
        publish it. Use the path the merged code supports, confirmed by the walkthrough test (the
        grammar editor, a config bundle, or `spur config push`).
   3. **Use it.** Add a partner with EDIFACT identifiers, an inbound channel, a mapping from the
      message type to JSON with a test case (`spur mapping test` against a local pack), a translation
      rule and a route; drop a message; follow it to the delivered output.
4. A walkthrough test in `tools/docs-site`, which uses only the importer's invented fixtures (ZZTEST):
   - it generates a pack, then makes the grammar and code lists available by the CLI path the page
     documents;
   - it runs a mapping test and then a message through the local runner, and compares the result with
     the output the page prints;
   - real-data checks skip without a local download (Q-1095).

## Acceptance criteria
- [ ] AC1 The walkthrough test passes using invented fixtures only, step by step as the page describes
  (CLI path; REQ-GRM-011, REQ-GRM-021).
- [ ] AC2 The page documents the browser path as WP-918 built it. The step names match the dialog's
  labels (test reads them from the dialog module).
- [ ] AC3 The commands, the `SPUR_EDIFACT_PACKS` variable and the lookup order equal the code's (test
  against `directoryPackRoots` and the importer's usage text).
- [ ] AC4 No page or test holds a UNECE-derived name, description, code value or note. Examples use the
  invented ZZTEST message or the invented sample formats, and say which real files the reader supplies
  (Q-1095; reviewer check plus the WP-911 scan).
- [ ] AC5 X12 examples use only the invented sample, with no ASC X12 transaction set (ADR-012).
- [ ] AC6 `pnpm docs:build` passes its link check.

## Test plan
Vitest in `tools/docs-site` driving the importer, the mapping test bench and the local runner over
invented fixtures; docs link check.

## Out of scope
Changes to the importer, the dialog or grammar storage.

## Frozen contracts
None.

## Size
About 900 to 1,300 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
