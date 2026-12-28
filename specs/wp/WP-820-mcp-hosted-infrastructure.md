# WP-820: MCP server: hosted infrastructure, WAF, alarms and runbook
Phase: P8 · Packages: infra/cdk (MCP stack or construct, deployment setting), docs/runbooks · Depends on: WP-819, WP-602b, WP-603, WP-605, WP-606
Requirements: REQ-MCP-001, REQ-MCP-009, REQ-SEC-011, REQ-SEC-018; section 16 alarms and runbooks; Q-956; P8 backlog entry 8 ("A hosted server is a new public entry point")

## Goal
A deployment can turn on the hosted MCP server with one CDK setting, off by default. It gets its own
Lambda with its own least-privilege role, its own route on a custom domain, WAF rules (per-IP limits and
the managed rule groups the API uses), logs without payloads or tokens, alarms and a runbook.

## Inputs
WP-819's handler; the API edge constructs (WP-602b, WP-603) and the WAF and throttle settings in
`infra/cdk/src/config/schema.ts`; alarm patterns (WP-605); the deploy pipeline (WP-606).

## Deliverables
1. Setting `mcp.enabled` (default false) and `mcp.domainName` in the CDK config schema.
2. Function, role (no AWS data access; only its logs and, if needed, reading its own config), route,
   WAF web ACL association, stage throttling.
3. Alarms: error rate, 5xx, throttles; runbook `docs/runbooks/mcp-server.md`.
4. Smoke test step in the deploy pipeline when enabled.

## Acceptance criteria
- [ ] AC1 With `mcp.enabled` false, synth produces no MCP resources (snapshot test).
- [ ] AC2 With it true, the function role has no DynamoDB, S3, Secrets Manager or Aurora permission
  (assertion test, REQ-SEC-011).
- [ ] AC3 The route has a WAF ACL with a per-IP rate rule and the same managed rule groups as the API.
- [ ] AC4 Every alarm has a runbook section.
- [ ] AC5 Logs written by the handler contain no `Authorization` header or token (log redaction test in
  `apps/mcp`).

## Test plan
CDK assertion and snapshot tests; handler log test.

## Out of scope
Deploying to production; the G7 review checks it on staging (WP-838).

## Frozen contracts
None.

## Size
About 600 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
