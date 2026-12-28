# CR-093: Holdout set E for Gate G7: webhook expectations, synchronous API steps and MCP steps

Raised by: Planner (P8), for Gate G7 · Date: 2026-12-28 · Status: approved
Frozen contracts: none of the AGENTS.md list. `specs/holdout-format.md` is the contract between the holdout writer and the runner, changed only by CR, as CR-037 and CR-065 did.
Blocks: WP-837 (webhooks and `sync`) and WP-837b (`mcp` step); the holdout writer writes set E after this CR is approved.
Spec refs: section 17 (holdout sets, Gate G7 as added by the P8 plan); `specs/holdout-format.md` format 2 (CR-037); REQ-API-015, REQ-API-016, REQ-SEC-017, REQ-MCP-001 to REQ-MCP-010; CR-092; CR-094; Q-955, Q-957, Q-959, Q-963

## Problem
Gate G7 needs an independent check of the P8 behaviour that an outside system sees: webhook events,
the synchronous endpoints and the MCP server. Format 2 has no step that calls `POST /sync/...`, no
expectation on what a webhook receiver got, and no way to call an MCP tool. Console journeys (onboarding, archive, invitations) already fit format 2's
`console` steps (CR-037 section 10).

## Proposed changes to `specs/holdout-format.md`
1. **Set E.** `set` may be `E` (format 2 only).
2. **Webhook twin.** A bundle cannot carry webhook subscriptions (they are tenant settings, not bundle
   items), so a format 2 manifest may give `webhooks`: a list of `{ "name", "events", "partnerCodes"?,
   "messageTypes"? }`. Before the first step the runner creates each subscription through the API,
   points it at the partner-simulator's webhook endpoint, keeps the returned secret in memory only,
   and deletes the subscriptions when the scenario ends.
3. **`expect.webhooks`.** A list of `{ "subscription", "match": { "event", "kind"?, "direction"?,
   "filename"?, "businessRef"?, "messageType"?, "id"? }, "count"? }`: the twin must have received
   matching events, each in a request whose signature verifies with the subscription's secret
   (REQ-SEC-017). A request with a bad signature fails the scenario. Symptom names the subscription,
   the event type and counts only.
4. **`sync` step.** `{ "do": "sync", "endpoint": "validate" | "translate", "file", "grammar"? ,
   "route"?, "as"?: "<role>", "expectStatus"?: 200, "expect"?: { "issues"?: [{ "code" }], "outputs"?:
   [{ "file", "compare": "byte" | "semantic" }] } }`. Calls the endpoint with a key of the given role
   (default `developer`) and compares the answer with the format 1 compare rules. Symptom names the step,
   endpoint, status and codes only, never response content.
5. **`mcp` step** (added by the spec owner's decision). The runner acts as a scripted MCP client, with
   no assistant: `{ "do": "mcp", "tool": "<tool name>", "arguments": { ... }, "as": "<role>",
   "transport"?: "stdio" | "http", "elicitation"?: "accept" | "decline" | "unsupported", "expect": {
   "error"?: "<code>", "fields"?: { "<result field path>": "<value or {{capture:...}}>" },
   "noPayload"?: true } }`.
   - It starts the MCP server over stdio with a key of the given role (default `operator`), or uses the
     hosted transport with a user token of that role when the target deployment turns it on
     (`transport: "http"`; a scenario asking for it on a deployment without it fails at load, exit 2).
   - It calls the named tool with the given arguments (substitution of captures as in section 7 of
     CR-037), declaring elicitation support as `elicitation` says (default `unsupported`) and answering
     an elicitation with accept or decline.
   - Expectations: the tool result's error code, or matching result fields; refusal for a role below
     the tool's minimum; a write tool refused when the client declares no elicitation support;
     `noPayload` asserts that no payload field (tree, file content) appears in the result, used when the
     tenant setting of CR-094 is off; and, for every `mcp` step, exactly one `mcp.tool_call` audit entry
     for the call, read through the API.
   - A manifest may give `tenantSettings: { "mcpPayloadAccess": true }`, which the runner sets through
     the API before the first step.
   - Symptoms name the step, the tool and codes only, never result content.

## Options
- **A. Set E with the additions (this CR).**
- **B. No new set; G7 relies on the builders' own tests and the security review.** Breaks the rule that
  every gate is judged by tests the builders did not write (section 17).

## Recommendation
Option A.

## Frozen contracts
None.

## Compatibility
Additive to format 2; format 1 and existing format 2 manifests keep their meaning.

## Open points for the spec owner
1. **Option A or B.** Suggested: A.
2. **Thresholds.** Suggested: 100% critical, 95% overall, as G3 to G5.
3. **MCP in set E.** Suggested at first: no. Decided: yes, through the `mcp` step above.

## Decision
Approved by the spec owner on 2026-12-28: **approve, include MCP**. Set E includes MCP scenarios through the `mcp` step (proposed change 5), in which the runner is a scripted MCP client with no assistant. Thresholds stay at 100% critical and 95% overall (open point 2 as suggested).
