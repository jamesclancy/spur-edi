# WP-839: MCP payload access: tenant setting, server-side enforcement, audit and console (CR-094)
Phase: P8 · Packages: packages/domain (`tenantSettingsSchema.mcpPayloadAccess`), packages/graphql (`Tenant.mcpPayloadAccess`, `setTenantMcpPayloadAccess`, MCP request detection, payload field guard, audit), apps/api (`schema.graphql`, manifest origin, MCP client id setting), apps/web (toggle with warning in the tenant security settings) · Depends on: WP-816, WP-815, WP-711, WP-513
Requirements: REQ-MCP-004, REQ-MCP-008, REQ-MCP-010, REQ-SEC-008, REQ-SEC-009, REQ-API-008, REQ-WEB-016, REQ-WEB-004; section 15 role matrix (MCP payload rows); CR-094; Q-957 (decided 2026-12-28: tenant opt-in for Operators)

## Goal
Admins turn MCP payload access on or off for the tenant (off by default), with a console warning that
document contents go to the assistant's model provider. The API recognises MCP requests without trusting
the client (MCP manifest documents, MCP app client tokens, or MCP headers) and resolves payload fields on
them only when the setting is on and the role is Operator or above. Every payload read through MCP is
audited, and turning the setting off takes effect on the next request.

## Inputs
CR-094 as approved; WP-711's `Tenant.mfaRequired` and `setTenantMfaRequired` as the model; the
persisted-document loader (`apps/api/src/persisted-documents.ts`) and the MCP manifest (WP-816); the
tool-call headers (WP-815); the download audit (REQ-SEC-008).

## Deliverables
1. The schema field and mutation; domain setting; audit with before and after values.
2. MCP request detection: the loader keeps each hash's manifest of origin; a setting
   `SPUR_MCP_CLIENT_IDS` lists OAuth client ids whose tokens are MCP (WP-819 sets it); headers from WP-815.
3. A field guard on every payload field REQ-MCP-004 lists (`Artifact.tree`, `Artifact.downloadUrl`,
   `ParseResult.tree`, `MappingTestCase.inputDownloadUrl`, `MappingTestCase.expectedDownloadUrl`,
   `MappingTestCaseResult.output`, `MappingTestCaseResult.diff`, `DryRunOutput.preview`,
   `ConfigBundle.downloadUrl`, `PresignedUpload.url`) for MCP requests: setting on, role Operator or above, scope respected; otherwise `FORBIDDEN` with
   `extensions.reason: "MCP_PAYLOAD_ACCESS_OFF"` or the role refusal. The setting is read per request.
4. Audit entry `mcp.payload_read` per resolved payload field (entity id the artifact id, field name and
   call id in `after`, no content), besides the existing download audit.
5. Console toggle (Admin only) with a confirmation that names the model-provider risk.

## Acceptance criteria
- [ ] AC1 `setTenantMcpPayloadAccess` is Admin only, audited with before and after, and `Tenant` shows the
  value; a tenant without the setting reads false (CR-094).
- [ ] AC2 With the setting off, an MCP request (each of the three detection rules tested on its own,
  including an MCP manifest document sent with no headers) for `tree` or `downloadUrl` answers
  `FORBIDDEN` with reason `MCP_PAYLOAD_ACCESS_OFF`; the same field from the console's document is
  served as before. A table test runs this check for every field in REQ-MCP-004's list.
- [ ] AC3 With it on, an Operator's MCP request gets the field and one `mcp.payload_read` audit entry per
  artifact and field; a Viewer is refused (REQ-MCP-010, REQ-SEC-008).
- [ ] AC4 Turning the setting off makes the very next MCP request refuse (no cache across requests).
- [ ] AC5 A scoped operator cannot read an out-of-scope artifact's tree through MCP (REQ-SEC-015).
- [ ] AC6 Console: non-admins do not see the toggle; turning it on needs the warning confirmation; axe
  finds no serious issue (REQ-WEB-016, REQ-WEB-007).
- [ ] AC7 No audit entry, log line or metric holds payload content.

## Test plan
Resolver and API harness tests for each detection rule and role; console component tests.

## Out of scope
The MCP payload tools and size limits (WP-840).

## Frozen contracts
`apps/api/schema.graphql` through CR-094.

## Size
About 900 to 1,200 changed lines, not counting the emitted SDL.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
