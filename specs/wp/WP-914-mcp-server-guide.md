# WP-914: MCP server guide: local and hosted
Phase: P9 · Packages: docs/guide/integrate (mcp.md), tools/docs-site (test that ties the tool list to the server's manifest) · Depends on: WP-901, WP-903, WP-815, WP-816, WP-817, WP-818, WP-819, WP-820, WP-837b, WP-839, WP-840, WP-838
Requirements: REQ-MCP-001 to REQ-MCP-010, REQ-SEC-018, REQ-WEB-016; ADR-013; Q-954 to Q-959; CR-094; Q-1124 (decision: add)

## Goal
The guide serves three readers. A tenant user can connect an AI assistant to Spur through the MCP
server, locally over stdio or through the hosted server, and knows what it can and cannot do. A tenant
admin understands the MCP payload setting before turning it on. A platform operator can turn on the
hosted server that WP-820 deploys. The guide's tool list comes from the server's own manifest, and a
test checks it.

## Inputs
REQ-MCP-001 to REQ-MCP-010 and REQ-WEB-016; `apps/mcp` (manifest, tools, resources, transports); the
hosted infrastructure and its switch (WP-820, `infra/cdk`); `docs/runbooks/mcp-server.md`; the payload
setting and tools (WP-839, WP-840).

## Deliverables
1. `docs/guide/integrate/mcp.md`:
   - Local use: running the stdio server beside the CLI with the user's API key (REQ-MCP-002); an
     example client configuration with placeholder values; local tools confined to a root folder.
   - Hosted use: the streamable HTTP endpoint, signing in with OAuth, one tenant per session
     (REQ-MCP-001 to REQ-MCP-003).
   - What the assistant can do:
     - read tools and resources, with paging (REQ-MCP-005);
     - partner text marked as data (REQ-MCP-006);
     - write tools (retry, reprocess, resend), only after the user confirms and only for Operator and
       above (REQ-MCP-007);
     - no configuration or secret tools.
   - Audit and limits: every tool call is audited (REQ-MCP-008), and calls are rate limited
     (REQ-MCP-009).
   - Payload access: off by default; the Admin toggle and its warning; who may read payloads; the size
     limit; every read audited (REQ-MCP-010, REQ-WEB-016, CR-094).
   - For platform operators: the hosted server is off by default; how to turn it on with the WP-820
     setting; what the deployment creates (a role without data access, WAF, alarms); a link to the
     runbook.
2. A test that the guide's tool and resource list equals the server's manifest, including each tool's
   minimum role and whether it needs confirmation.

## Acceptance criteria
- [ ] AC1 The tool and resource list equals the manifest in `apps/mcp`, including names, minimum roles
  and confirmation flags (test; REQ-MCP-004, REQ-MCP-007).
- [ ] AC2 The payload section states the default, the Admin-only toggle, the roles that may read, the
  size limit and the audit. The reviewer cites a test for each (REQ-MCP-010).
- [ ] AC3 The hosted setup steps name the real CDK setting and its default, checked against
  `infra/cdk` (the reviewer cites WP-820's synth test).
- [ ] AC4 The client configuration examples hold placeholders only, never a value that looks like a
  real key.
- [ ] AC5 `pnpm docs:build` passes its link check.

## Test plan
Vitest in `tools/docs-site` against the manifest; docs link check.

## Out of scope
Changes to the MCP server or its infrastructure; guides for particular assistant products beyond one
generic client configuration.

## Frozen contracts
None.

## Size
About 500 to 800 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
