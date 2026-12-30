# WP-818: MCP server: write tools with human confirmation
Phase: P8 · Packages: apps/mcp, packages/graphql, apps/api (schema only, CR-115) · Depends on: WP-817, WP-504b, WP-801, WP-815
Requirements: REQ-MCP-007, REQ-MCP-008, REQ-API-009, REQ-SEC-018; section 15 role matrix ("Retry, reprocess, resend"); Q-955; P8 backlog entry 8 ("Read-only first", "Prompt injection")

## Goal
`retry_documents`, `reprocess_documents` and `resend_documents` call the existing bulk mutations
and return the `Run` to poll, but only after the human confirms the exact call through MCP elicitation.
A client without elicitation gets the tools refused. Viewer credentials never see the tools.

## Inputs
Q-955 as answered; `retryArtifacts`, `reprocessArtifacts`, `resendArtifacts`; `get_run` from WP-817;
the MCP elicitation capability of the pinned protocol version.

## Deliverables
1. Three tools (at most 200 ids per call), listed only when `me { role }` (CR-115) shows Operator or above.
2. Confirmation: before each call the server sends an elicitation naming the tool, the number of
   documents, the first ids and, for resend, the target channel; only an explicit accept runs the
   mutation. Any confirmation-looking field in tool input is ignored.
3. Results: run id and per-id `UserError`s, partner text marked as data.

## Acceptance criteria
- [ ] AC1 With a client that declines, the mutation is never sent; with one that accepts, it is sent once
  and the run id returned (REQ-MCP-007).
- [ ] AC2 A client that did not declare elicitation gets a tool error and no mutation is sent.
- [ ] AC3 A viewer key's tool list has no write tools; calling one by name anyway is refused before any
  API request, and the API would also answer FORBIDDEN (defence in depth test).
- [ ] AC4 Tool input that contains `"confirmed": true` or similar does not skip the elicitation.
- [ ] AC5 Each call writes the tool-call audit entry and the mutation's own audit entry (REQ-MCP-008,
  REQ-API-008).
- [ ] AC6 Discard, run route and every config, secret, user and key operation are absent from the
  manifest (contract test).

## Test plan
MCP client harness with an elicitation-capable fake client and one without; manifest contract test.

## Out of scope
Discard and run route (never tools, Q-955).

## Frozen contracts
`apps/api/schema.graphql`: `Me.role`, as CR-115 (approved 2026-12-30) says, and nothing else.

## Size
About 600 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
