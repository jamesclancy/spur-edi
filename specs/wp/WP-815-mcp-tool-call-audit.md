# WP-815: MCP tool-call audit in the API
Phase: P8 · Packages: apps/api (header handling), packages/graphql (`audit.ts` tool-call entries, request context) · Depends on: WP-513, WP-517, WP-505
Requirements: REQ-MCP-008, REQ-API-008, REQ-SEC-008; Q-959; Q-977; P8 backlog entry 8 ("Audit")

## Goal
Requests that carry `Spur-Mcp-Tool` and `Spur-Mcp-Call` headers are audited per request, grouped by call id
(Q-977): action `mcp.tool_call`, entity type `mcp_tool_call`, entity id the call id, and the tool
name, operation name and outcome in `after`. This needs no frozen contract change and lands before the MCP server so
every tool is audited from its first release.

## Inputs
Q-959 as answered; `packages/graphql/src/audit.ts` (`AuditLog`); the request context; the audit log
screen and `AuditFilter.action`.

## Deliverables
1. Header parsing with Zod (tool name: lower-case letters, digits, `_` and `.`, at most 64; call id:
   UUID). A request with only one of the two headers, or a malformed one, is refused with HTTP 400
   before the operation runs.
2. Per (tenant, call id) (Q-977): the first request writes the entry; each later request of the same
   call writes a continuation row with the same call id as entity id, its own operation name and
   outcome. `audit_event` stays append-only (WP-005); the audit log groups the rows by call id
   (`AuditFilter.entityId`).
3. Outcome: `ok` or the GraphQL error code; never variables or results.

## Acceptance criteria
- [ ] AC1 A query with both headers writes one `audit_event` with action `mcp.tool_call`, the principal
  as actor, entity id equal to the call id, and `after` holding tool, operations and outcome (Q-959).
- [ ] AC2 Three requests with one call id leave the first request's entry and two continuation rows,
  all with that call id as entity id, so the audit log can group them by call id (Q-977).
- [ ] AC3 Variables and results never appear in the entry (test with partner-looking text in
  variables).
- [ ] AC4 Requests without the headers write nothing new (existing audit behaviour unchanged).
- [ ] AC5 Malformed headers are refused and audited nowhere.
- [ ] AC6 A refused request (FORBIDDEN, RATE_LIMITED) still writes its entry with that outcome.

## Test plan
API harness tests with the memory audit store and Postgres.

## Out of scope
The MCP server (WP-816).

## Frozen contracts
None (`audit_event.entity_id` holds the call id, Q-959).

## Size
About 400 to 600 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
