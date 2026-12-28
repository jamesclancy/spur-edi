# WP-816: MCP server: app, stdio transport, auth, operation manifest and first read tools (ADR-013)
Phase: P8 · Packages: apps/mcp (new), apps/api (load the MCP persisted manifest), specs/adr (ADR-013 status, if accepted) · Depends on: WP-815, WP-801, WP-517, WP-607, WP-504
Requirements: REQ-MCP-001 to REQ-MCP-006, REQ-MCP-010, REQ-API-002, REQ-API-006, REQ-SEC-001, REQ-SEC-018; ADR-013; Q-954, Q-957, Q-958; P8 backlog entry 8

## Goal
`apps/mcp` exists with a stdio entry point (`spur-mcp`) that a developer configures in an MCP client
with `SPUR_API_URL` and `SPUR_API_KEY`. It is a GraphQL client of the API using only persisted
operations from its own manifest, which the API loads beside the web and CLI manifests. It exposes the
first read tools: `search_documents` (`artifacts`), `get_document` (`artifact` with events and error),
`get_trace` (`trace`). Every tool call sends the WP-815 audit headers and returns partner text inside a
marked data block.

## Inputs
ADR-013 and Q-958 (dependency); `apps/cli/src/config/client.ts` (key handling, `secureUrl`, Zod
response validation) as the pattern; `apps/api/src/persisted-documents.ts`; REQ-MCP texts.

## Deliverables
1. Package scaffold, licence and osv checks of the SDK recorded in the PR (ADR-013 conditions); exact
   pin; only `apps/mcp` imports it.
2. Pinned protocol version; refusal of other versions.
3. Credential from the environment only; URL checks as the CLI's `secureUrl`.
4. GraphQL Codegen persisted manifest for `apps/mcp`; the API loads it (REQ-API-006) and records that
   these hashes come from the MCP manifest, so it can recognise MCP requests without trusting headers
   (CR-094). A contract test walks every manifest operation and fails if a payload field (`tree`,
   `downloadUrl`, `ParseResult.tree`, test case URL fields) is selected by an operation that is not on
   the payload-tool allowlist. The allowlist is empty in this package; WP-840 adds its operations,
   which the API serves only behind the tenant setting check of WP-839 (REQ-MCP-004, Q-957).
5. Three tools with Zod input schemas (no tenant id; `first` at most 200, default 50) and trimmed
   outputs; partner-controlled strings returned inside a fenced data block with a fixed preamble.
6. Errors mapped to MCP tool errors with the API's code, never stack traces.
7. README for the app: configuration, the MFA note of Q-954, the data-marking rule.

## Acceptance criteria
- [ ] AC1 The licence gate and osv-scanner pass with the SDK; no package other than `apps/mcp` depends
  on it (ADR-013).
- [ ] AC2 An MCP client test harness over stdio initialises with the pinned protocol version and lists
  exactly the three tools; another version is refused (REQ-MCP-001).
- [ ] AC3 Each tool sends only persisted document hashes; the production-mode API (persisted only)
  answers them; an ad-hoc query is never sent (REQ-API-006).
- [ ] AC4 No tool input schema has a tenant field; a key of tenant A cannot read tenant B's artifact id
  through any tool (NOT_FOUND passes through) (REQ-MCP-003, REQ-SEC-001).
- [ ] AC5 The manifest contract test fails on a fixture operation outside the allowlist that selects
  `tree`, and on one that selects `downloadUrl` through a fragment (REQ-MCP-004).
- [ ] AC6 A file name containing instruction-like text appears only inside the data block (REQ-MCP-006).
- [ ] AC7 Each tool call sends `Spur-Mcp-Tool` and a fresh `Spur-Mcp-Call` and produces one audit entry
  through the API (REQ-MCP-008).
- [ ] AC8 `RATE_LIMITED` from the API becomes a tool error that states the retry time (REQ-MCP-009).
- [ ] AC9 The key never appears in logs, tool results or error messages.

## Test plan
In-process MCP client over stdio against the API test harness; manifest contract test; licence and osv
gates in CI.

## Out of scope
Other read tools and resources (WP-817); write tools (WP-818); hosted transport (WP-819, WP-820); the
MCP payload setting and payload tools (WP-839, WP-840).

## Frozen contracts
None.

## New dependencies
`@modelcontextprotocol/sdk` in `apps/mcp` only, under ADR-013: licence gate and osv-scanner must pass;
if not, stop and raise a question (ADR-013 fallback).

## Size
About 1,200 to 1,500 changed lines, not counting the generated manifest and lockfile.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
