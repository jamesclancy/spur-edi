# CR-094: A tenant setting that lets the MCP server return payload content to Operators

Raised by: Planner (P8), from the Q-957 decision of 2026-12-28 · Date: 2026-12-28 · Status: approved
Frozen contracts: `apps/api/schema.graphql` (a field on `Tenant` and one mutation). `packages/db/schema` does not change: the setting is stored in `tenant.settings` (jsonb), as `mfaRequired` is (CR-041), with the schema in `packages/domain` (not frozen). `packages/ports/src`, `packages/tracking/src/keys.ts`, `packages/grammar/schema` and `packages/mapping-sdk/index.d.ts` do not change.
Blocks: WP-839 (setting, enforcement, audit, console) and WP-840 (MCP payload tools).
Spec refs: Q-957 (decided 2026-12-28: tenant opt-in for Operators); REQ-MCP-004, REQ-MCP-010, REQ-MCP-008 (section 13, as amended by the P8 decisions); section 15 role matrix ("Download payloads, view trees"); REQ-SEC-008, REQ-SEC-009; REQ-API-008; CR-041 and WP-711 (`Tenant.mfaRequired`, `setTenantMfaRequired`) as the model; Q-959 (MCP request headers)

## Problem
The spec owner decided (Q-957) that the MCP server may return payload content (artifact trees, file
contents, parse results) only when the tenant has turned on a setting, and only to Operator and above.
Payload content sent to an assistant leaves the tenant's control: it goes to the model provider the user
chose. There is no tenant setting for this, no way for the API to refuse payload fields to MCP calls
while still serving them to the console, and no audit of payload reads through MCP.

## Proposed changes

### 1. `apps/api/schema.graphql`
```graphql
type Tenant {
  # ...existing fields
  """
  True when the MCP server may return payload content (trees, file contents, parse results) to
  Operators and above in this tenant. Off by default (Q-957).
  """
  mcpPayloadAccess: Boolean!
}

extend type Mutation {
  "Admin only. Turns MCP payload access on or off; audited with before and after values."
  setTenantMcpPayloadAccess(enabled: Boolean!): TenantPayload!
}
```
`TenantPayload` exists (CR-041). The mutation acts on the tenant of the request scope.

### 2. Not frozen
- `tenantSettingsSchema` gains `mcpPayloadAccess: z.boolean().optional()` (absent means false).
- **What counts as an MCP request.** The API treats a request as an MCP request when any of these hold:
  it carries the `Spur-Mcp-Tool` or `Spur-Mcp-Call` header (Q-959); its persisted document comes from
  the MCP manifest (the API knows which manifest each hash was loaded from); or its bearer token was
  issued to the MCP OAuth app client (WP-819). The second and third rules do not depend on the client,
  so the hosted server, whose tokens always come from the MCP app client, is enforced server-side and
  never trusted.
- **Enforcement.** On an MCP request, the fields `Artifact.tree`, `Artifact.downloadUrl`,
  `ParseResult.tree` and the mapping test case download URLs resolve only when the tenant's
  `mcpPayloadAccess` is true and the principal's role is Operator or above (and, for a scoped member,
  the artifact is in scope, REQ-SEC-015). Otherwise they answer a GraphQL error `FORBIDDEN` with
  `extensions.reason: "MCP_PAYLOAD_ACCESS_OFF"` (or the existing role refusal). The API reads the
  setting at each request, with no cache that outlives the request, so turning it off takes effect on
  the next request.
- **Audit.** Each payload field resolved on an MCP request writes one `audit_event` (action
  `mcp.payload_read`, entity type `artifact`, entity id the artifact id, `after` holding the field name
  and the tool-call id), in addition to the download audit that `downloadUrl` already writes
  (REQ-SEC-008). Content is never stored in the audit entry.
- **Size limits.** The MCP server returns at most 256 KiB of payload text per tool result: trees as
  JSON, files as UTF-8 text fetched from the presigned URL by the server (binary files are refused with
  a message). Larger content is cut and the result says so with the full size. The presigned URL itself
  is never passed to the model.
- **Console.** The tenant security settings (where WP-711 put the MFA policy) gain a toggle, off by
  default. Turning it on needs a confirmation dialog that states that document contents, which can hold
  personal and commercial data, will be sent to the assistant's model provider, outside the tenant's
  control.

## Options
- **A. Tenant setting in `tenant.settings`, enforced by the API (this CR).**
- **B. Enforce in the MCP server only.** A modified stdio client, or a bug in the hosted server, would
  bypass it; the decision asks for server-side enforcement.
- **C. A capability scope on API keys (`payload:mcp`).** Per key rather than per tenant, so an admin
  cannot turn it off for the whole tenant at once; also needs a scope vocabulary change (Q-071).

## Recommendation
Option A.

## Frozen contracts
`apps/api/schema.graphql` only.

## Compatibility
Additive: one field and one mutation. Tenants without the setting read false, so nothing changes until
an admin turns it on.

## Limits of the design
A stdio user with an Operator key can always call the API directly, outside the MCP server, and read
payloads as the role matrix allows; the setting governs what flows through the MCP server, not what a
key may do elsewhere. The documentation says so.

## Open points for the spec owner
1. **Option A, B or C.** Suggested: A.
2. **Size limit.** Suggested: 256 KiB of payload text per tool result.
3. **Parse results.** `ParseResult.tree` needs an upload first (`createUpload`, `parseSample`).
   Suggested: in P8 the MCP payload tools read artifact trees and file contents only; parse results are
   covered by the same rule if a later tool uses them.

## Decision
Approved by the spec owner on 2026-12-28, as written: option A. The open points take the suggested answers above: at most 256 KiB of payload text per tool result; P8 payload tools read artifact trees and file contents only.
