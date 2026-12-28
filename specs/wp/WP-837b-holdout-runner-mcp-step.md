# WP-837b: Holdout runner support for set E: the `mcp` step (CR-093)
Phase: P8 · Packages: tools/holdout-runner (manifest schema, `mcp` step, `tenantSettings`, audit check) · Depends on: WP-837, WP-818, WP-819, WP-840
Requirements: section 17 holdout sets and Gate G7 items 1 and 4; REQ-MCP-001 to REQ-MCP-010; CR-093 (approved 2026-12-28, include MCP, change 5); CR-094; Q-955, Q-957, Q-959

## Goal
The holdout runner can run set E's MCP scenarios. In an `mcp` step it acts as a scripted MCP client,
with no assistant: it calls a named tool with given arguments, as a given role, over stdio (or the hosted
transport when the target deployment turns it on), and checks the result's error code or fields, role
refusals, write tools refused without elicitation, no payload while the tenant setting is off, and one
`mcp.tool_call` audit entry per call. Symptoms name the step, tool and codes only.

## Inputs
CR-093 change 5; WP-837's set E manifest support; `apps/mcp` (WP-816 to WP-819) and the payload tools
(WP-840); the audit log query (`auditEvents` with action `mcp.tool_call`).

## Deliverables
1. Manifest schema: the `mcp` step and the `tenantSettings` field.
2. A scripted MCP client: starts `apps/mcp` over stdio with a key of the step's role created for the
   scenario, or connects to the hosted transport with a user token of that role; declares elicitation
   per the step (`accept`, `decline` or `unsupported`, default `unsupported`) and answers it.
3. Checks: `expect.error`, `expect.fields` (with capture substitution), `expect.noPayload`, and the
   audit-entry count for the call id.
4. `tenantSettings.mcpPayloadAccess` set through `setTenantMcpPayloadAccess` before the first step.
5. Report lines that never contain tool results, arguments or audit content.

## Acceptance criteria
- [ ] AC1 A sample `mcp` step (runner test, not a holdout scenario) calling `search_documents` as a viewer
  passes and finds one `mcp.tool_call` audit entry for its call.
- [ ] AC2 `retry_documents` as a viewer expects and gets the role refusal; as an operator with
  `elicitation: "unsupported"` it expects and gets the refusal; with `"accept"` it returns a run id.
- [ ] AC3 A payload tool with the tenant setting off passes `noPayload`; with
  `tenantSettings.mcpPayloadAccess: true` and an operator key it returns the tree field.
- [ ] AC4 `transport: "http"` on a target without the hosted server fails at load with exit 2.
- [ ] AC5 A failing `mcp` step's symptom names the step, tool and codes only (test with a result holding
  a marker string that must not appear in the report).
- [ ] AC6 Keys created for a scenario are revoked at its end, also after a failure.

## Test plan
Runner unit tests with a fake MCP server; one integration run of a sample manifest on the local stack.

## Out of scope
Writing set E scenarios; scenarios that need an assistant.

## Frozen contracts
None (`specs/holdout-format.md` through CR-093).

## Size
About 800 to 1,100 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
