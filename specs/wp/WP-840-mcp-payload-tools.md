# WP-840: MCP payload tools behind the tenant setting
Phase: P8 · Packages: apps/mcp (payload tools, manifest allowlist, size limits) · Depends on: WP-839, WP-817
Requirements: REQ-MCP-004, REQ-MCP-006, REQ-MCP-010; CR-094; Q-957

## Goal
Two payload tools, `get_document_tree` (an artifact's tree) and `get_file_content` (a file artifact's
content as text), are added to the MCP server and to its manifest's payload-tool allowlist. They return at
most 256 KiB of payload text, marked as data, and never pass a presigned URL to the model. They work only
when the API allows it (tenant setting on, Operator and above); otherwise they return the API's refusal
as a tool error that tells the user an admin can turn the setting on.

## Inputs
WP-839's enforcement and audit; WP-816's manifest and contract test; WP-817's tools.

## Deliverables
1. The two tools, listed only when `me` shows Operator or above and the tenant's `mcpPayloadAccess` is
   true (the API still decides on every call).
2. `get_file_content`: the server fetches the presigned URL itself (an S3 URL from the API only, https,
   no redirects), decodes UTF-8 and refuses binary content; cuts at 256 KiB and states the full size.
3. The two operations on the payload-tool allowlist of the manifest contract test.
4. Payload text inside the data block of REQ-MCP-006 with the fixed preamble.

## Acceptance criteria
- [ ] AC1 With the setting on and an operator key, `get_document_tree` returns the tree and the API writes
  one `mcp.payload_read` entry (REQ-MCP-010).
- [ ] AC2 With the setting off, both tools return a tool error with reason `MCP_PAYLOAD_ACCESS_OFF` and no
  content; for a viewer, the tools are not listed and a direct call is refused.
- [ ] AC3 A 1 MiB text file is returned cut at 256 KiB with its full size stated; a binary file is
  refused; the presigned URL appears nowhere in the result.
- [ ] AC4 The contract test passes with the two allowlisted operations and still fails on a fixture
  operation outside the allowlist that selects a payload field (REQ-MCP-004).
- [ ] AC5 Payload text appears only inside the data block (REQ-MCP-006).

## Test plan
MCP client harness tests against the API harness with the setting on and off.

## Out of scope
Parse results through MCP (CR-094 open point 3).

## Frozen contracts
None.

## Size
About 500 to 800 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
