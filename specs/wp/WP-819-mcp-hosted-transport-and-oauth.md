# WP-819: MCP server: hosted streamable HTTP transport with OAuth
Phase: P8 · Packages: apps/mcp (HTTP entry point, OAuth resource-server checks, sessions), infra/cdk (Cognito resource server and app client for MCP only) · Depends on: WP-817, WP-818, WP-839, WP-603b, WP-711
Requirements: REQ-MCP-001, REQ-MCP-002, REQ-MCP-003, REQ-MCP-009, REQ-SEC-002, REQ-SEC-018; ADR-010; Q-954, Q-956; P8 backlog entry 8 ("Transports", "Authentication")

## Goal
`apps/mcp` has a streamable HTTP entry point for a hosted server. It acts as an OAuth protected
resource: it publishes its resource metadata naming the deployment's authorization server, accepts only
access tokens from that issuer with the MCP audience, never API keys, and forwards the token to the API
so the tenant MFA policy and every role check apply. Each session is bound to one tenant at start and
limited in calls per minute.

## Inputs
Q-954 and Q-956 as answered; WP-816 and WP-817 tools (without the local tools); the Cognito pool and
pre-token trigger (WP-603b, WP-711); `jose` (already in the lockfile) for token checks.

## Deliverables
1. HTTP entry point (Lambda handler and local Node server) for the pinned protocol's streamable HTTP
   transport; protected resource metadata document; `WWW-Authenticate` on 401.
2. Token checks: signature through the issuer's keys, issuer, audience (the MCP resource), expiry, token
   use; API keys and ID tokens refused.
3. Session: created after a valid token and a tenant chosen by the token's memberships (the client
   names a tenant slug; the API's `me` must list it); session id random, bound to the token subject and
   tenant; a token for another subject cannot use the session.
4. Per-session limit (60 tool calls per minute by default) on top of REQ-API-014.
5. The MCP app client's id is passed to the API's configuration, so the API treats every request with
   such a token as an MCP request and applies the payload setting server-side (CR-094, WP-839).
6. CDK: a Cognito resource server and an app client for MCP clients (authorization code with PKCE,
   short access-token lifetime, refresh), no change to the console app client.
7. Before the hosted transport is enabled, a dependency check against ADR-013, recorded in the PR: the
   SDK's `hono` (4.13.28 in the lockfile) and `@hono/node-server` (2.2.0), transitive dependencies of
   `@modelcontextprotocol/sdk` 1.32.3, pass the licence gate read from their own installed metadata and
   osv-scanner reports no high or critical finding for them (ADR-013 conditions 1 and 2), and the PR
   states how condition 4 is met: either the transport serves through the SDK's own HTTP handling,
   with `hono` coming in only as the SDK's dependency, or it uses Node's `http` module. If a check
   fails, stop and raise a question before enabling HTTP.

## Acceptance criteria
- [ ] AC1 Requests without a token get 401 with `WWW-Authenticate` pointing at the metadata document;
  the metadata names the deployment's issuer (REQ-MCP-002).
- [ ] AC2 Tokens with the wrong issuer, audience, an expired time, an ID token and an API key are all
  refused with 401, before any API call.
- [ ] AC3 A session bound to tenant A cannot reach tenant B, and a token for user X cannot use user Y's
  session id (REQ-MCP-003).
- [ ] AC4 For a tenant that requires MFA, a token without the MFA claim gets the API's `MFA_REQUIRED`
  refusal passed through as a tool error (REQ-SEC-002).
- [ ] AC5 The 61st tool call in a minute in one session is refused with the retry time (REQ-MCP-009).
- [ ] AC6 Local tools (`test_mapping_folder`, `validate_grammar_file`) are not offered on HTTP.
- [ ] AC7 CDK tests: the MCP app client is separate from the console's, uses PKCE and allows only the MCP
  resource's scopes.
- [ ] AC8 With the tenant's MCP payload access off, a payload tool through the hosted server is refused by
  the API even if the request omits the MCP headers (the token's client id decides, CR-094).
- [ ] AC9 The licence gate and osv-scanner pass with `hono` and `@hono/node-server` installed; no
  package other than `apps/mcp` imports either, and `apps/mcp` code imports neither directly unless
  the PR records why ADR-013 condition 4 still holds (ADR-013).

## Test plan
HTTP transport tests with tokens signed by a test key set; session tests; CDK assertions; one test
against `mock-oauth2-server` on the local stack.

## Out of scope
Lambda, route, WAF and alarms (WP-820).

## Frozen contracts
None.

## Size
About 1,100 to 1,400 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
