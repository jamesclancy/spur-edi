# WP-817: MCP server: remaining read tools, resources and local tools
Phase: P8 · Packages: apps/mcp · Depends on: WP-816, WP-205, WP-516, WP-530
Requirements: REQ-MCP-003 to REQ-MCP-006, REQ-ENG-007 (error catalogue), REQ-GRM-018, REQ-API-002; Q-956; P8 backlog entry 8 ("Example tools", "Resources")

## Goal
The MCP server covers the backlog's read use cases: runs and stats, partners, partner groups,
channels, routes, translation rules and `resolveTranslation`, explaining a failure against the error
catalogue, grammar documentation and mapping source as resources, and two local-only tools for a
developer's folder: run a mapping's test cases (`spur mapping test --json` logic) and validate a
grammar file (`validateGrammarSchema`).

## Inputs
WP-816's app; the queries listed in the P8 backlog entry 8; `ERROR_CATALOGUE`; `listCompletions`,
`pathDocs`, `fieldDocs`; the CLI's mapping test library (WP-205).

## Deliverables
1. Tools: `list_runs`, `get_run`, `get_stats`, `list_partners`, `list_channels`, `list_routes`,
   `list_translation_rules`, `resolve_translation`, `explain_error` (an artifact's error with the
   catalogue entry's help and retryability).
2. Resources: `spur://errors` (catalogue), `spur://grammars/{id}` (documentation only, no sample
   payloads), `spur://mappings/{id}` (source of the current version; Developer and above by the API).
3. Local tools, offered only on stdio: `test_mapping_folder` (path argument, read-only, no network) and
   `validate_grammar_file`; both resolve the path inside a root folder given at start
   (`SPUR_MCP_ROOT`) and refuse paths outside it.
4. Every partner-controlled string in the data block (REQ-MCP-006).
5. `PAYLOAD_FIELDS` in `apps/mcp/src/payload-tools.ts` holds every payload field REQ-MCP-004 lists:
   besides WP-816's five, `MappingTestCaseResult.output`, `MappingTestCaseResult.diff`,
   `DryRunOutput.preview`, `ConfigBundle.downloadUrl` and `PresignedUpload.url`, so the manifest
   contract test keeps them out of every operation not on the payload-tool allowlist.

## Acceptance criteria
- [ ] AC1 Every listed tool and resource answers through persisted operations, pages at 50 by default and
  200 at most, and selects none of the payload fields REQ-MCP-004 lists; the manifest contract test
  fails on an operation outside the payload-tool allowlist that selects any of the ten
  (REQ-MCP-004, REQ-MCP-005).
- [ ] AC2 `explain_error` returns the code, severity, retryable flag and help text from the catalogue for
  each catalogue code (table test over `ERROR_CATALOGUE`).
- [ ] AC3 `spur://mappings/{id}` as a viewer key answers what the API answers for that role.
- [ ] AC4 `test_mapping_folder` gives the same pass and fail counts as `spur mapping test --json` on the
  WP-207 sample folders; `../` and symlinks out of `SPUR_MCP_ROOT` are refused.
- [ ] AC5 The local tools are absent from the tool list of a server started for hosted use.
- [ ] AC6 Each tool call writes one audit entry (REQ-MCP-008).

## Test plan
MCP client harness tests over stdio against the API harness; path-escape tests; table tests.

## Out of scope
Write tools (WP-818); payload tools (WP-840, behind the tenant setting of WP-839); hosted grammar validation without saving and hosted ad-hoc mapping tests (left
out of P8, Q-956).

## Frozen contracts
None.

## Size
About 1,000 to 1,300 changed lines, not counting the generated manifest.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
