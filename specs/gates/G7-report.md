# Gate G7 report: v1.2 (P8)

Prepared by: (station) · Date: (date) · Commit: `(sha)` (origin/main, after #(pr))
Spec refs: section 17 "Phase gates" G7 items 1 to 7; section 18 P8 (WP-801 to WP-843); Q-1094 and
CR-131 (staging conditions deferred with G6-full); `docs/security/p8-review.md`;
`docs/runbooks/g7-verification.md`

The gatekeeper decides. You approve Gate G7 by merging the pull request of the gate-report run
that fills in this template, not the pull request that adds the template (WP-838).

This is the template WP-838 delivers. A gate-report run fills each **Result** field, the
recommendation and the automated checks, and leaves every evidence line in place. Each evidence
item names a test file in backticks, then `›` and the title of a test or describe declaration in
double quotes (a further `›` and quoted text names a case of that block's table), or names a
runbook step (`G7-nn`);
`tools/repo-checks/src/g7-evidence-check.ts` (in `pnpm repo:check`) fails when an item has none, a
cited test is gone or skipped, or a cited step is not in the runbook. The items are the proof the
gate asks for, not every test: search the repository for the requirement id to see the rest.

Result values: **Met**, **Not met**, or **Deferred to G6-full** (only items 1 and 7, staging
parts, Q-1094). With any item deferred the recommendation is at most a partial pass, and v1.2 is
not released before the deferred parts run on staging.

## Recommendation: (GO / PARTIAL / NO-GO)

(One paragraph: which items are met, which deferred, what approving accepts.)

## Pass conditions (section 17, G7)

### Item 1: holdout set E (MCP scenarios included) and set D on staging

Set E: 100% critical, 95% overall. Set D re-run on staging: 100% critical, 98% overall.

- Set E: runbook step G7-05, run by the integrator outside the repository.
- Set D on staging: runbook step G7-04 (deferred with G6-full, Q-1094).
- Set E results: (placeholder: supplied by the integrator; pass counts by critical and overall,
  failing scenario names and symptoms only, never scenario text)
- **Result**:

### Item 2: access (cross-tenant, cross-scope, invitations, provider binding, member removal)

Cross-tenant suite (REQ-SEC-001) and cross-scope suite (REQ-SEC-015), new paths included:

- `packages/graphql/test/member-scope.test.ts` › "REQ-SEC-015 WP-807 AC5 classifies every query, mutation and reachable object field"
- `apps/api/test/cross-scope.test.ts` › "REQ-SEC-015 REQ-API-004 WP-806 AC3 a mixed list acts only on the in-scope id, with NOT_FOUND at the others"
- `apps/api/test/invitations.int.test.ts` › "WP-804 AC7 REQ-SEC-001 another tenant admin cannot list, resend or revoke"
- `apps/api/test/identity-providers.int.test.ts` › "WP-809 AC5 REQ-SEC-001 a viewer is refused and tenants see only their own provider"
- `apps/api/test/config-archive.int.test.ts` › "WP-822 AC5 REQ-SEC-001 another tenant can neither see, archive, restore nor list the item"
- `apps/api/test/sync.test.ts` › "REQ-SEC-001 WP-821 AC4 a key of tenant A on tenant B answers 404"
- `apps/api/test/sync.test.ts` › "REQ-SEC-015 WP-821 a scoped member is refused on both endpoints"
- `apps/api/test/webhooks.int.test.ts` › "REQ-SEC-001 REQ-CON-003 WP-811 AC1 a partner of another tenant is refused, nothing changes"

Invitations (wrong, reused, revoked, expired token, other email, other tenant's provider):

- `apps/api/test/invitations.int.test.ts` › "WP-804 AC3 AC4 wrong, revoked and expired tokens, no verified email and another email get one NOT_FOUND"
- `apps/api/test/invitations.int.test.ts` › "WP-804 AC3 AC4 the invited user previews, accepts once and gets the invited role"
- `packages/db/test/invitations.int.test.ts` › "WP-804 AC3 an expired or revoked invitation is not accepted and adds no membership"
- `packages/db/test/invitations.int.test.ts` › "WP-804 AC3 REQ-SEC-014 two concurrent accepts of one invitation: exactly one wins"
- `packages/graphql/test/identity-provider-binding.test.ts` › "WP-810 AC2 a user of another tenant provider gets the same NOT_FOUND on preview and accept"
- `apps/api/test/identity-providers.int.test.ts` › "WP-810 AC1 AC2 REQ-SEC-016 a user of acme provider is bound to acme, and globex cannot invite them"

Tenant identity provider binding:

- `apps/api/test/auth-binding.test.ts` › "WP-810 AC1 a token of acme provider is FORBIDDEN on globex, and me lists acme only"
- `apps/api/test/auth-binding.test.ts` › "WP-810 AC1 a malformed tenant provider name reaches no tenant (fail closed)"
- `packages/adapters-aws/test/pre-token-provider.test.ts` › "WP-810 AC5 the name comes only from identities: other attributes and earlier claims are ignored"
- Auth-stack deploy keeps tenant providers: runbook step G7-03.

Member removal (removed user and their keys refused at once):

- `apps/api/test/remove-member.int.test.ts` › "WP-803 AC1 AC3 REQ-API-013 REQ-API-008 Q-071 a removed admin is audited once, their session is FORBIDDEN and their key UNAUTHENTICATED"
- `apps/api/test/remove-member.int.test.ts` › "WP-803 AC3 a removed developer loses tenant access on the next request"
- `apps/api/test/revoke-keys-on-removal.int.test.ts` › "WP-841 AC1 REQ-API-013 REQ-API-008 removing a member with three keys revokes the two live ones at the removal time and audits each"

CI on the release commit ran these suites: runbook step G7-01.

- **Result**:

### Item 3: webhooks (destination suite, reference verifier, no payload in events)

- `apps/worker/test/webhook.test.ts` › "WP-813 AC3 REQ-SEC-012 every special-purpose range is refused at connect, logged refused, not retried"
- `packages/channels/test/destination.test.ts` › "CR-038 REQ-SEC-012 the range table names an RFC 6890 entry for every row"
- `packages/channels/test/webhook-client.test.ts` › "WP-713 AC13 REQ-SEC-012 DNS rebinding: public at check time, private at connect time, is refused"
- `apps/worker/test/webhook.test.ts` › "WP-813 AC3 REQ-SEC-012 a name whose answer changes between check and connect is refused"
- `apps/worker/test/webhook.test.ts` › "WP-813 AC3 a 3xx answer is not followed and is retried"
- `packages/channels/test/http-out-destination.test.ts` › "CR-038 REQ-CH-009 a 302 to a loopback URL is not followed and is CHANNEL_REJECTED (AC6)"
- `apps/web/test/webhooks-lib.test.ts` › "REQ-SEC-017 WP-814 the example accepts a genuine request and either signature in a rotation"
- `apps/web/test/webhooks-lib.test.ts` › "REQ-SEC-017 WP-814 the example refuses a changed body, a wrong secret and an old timestamp"
- `apps/worker/test/webhook.test.ts` › "WP-813 AC1 REQ-SEC-017 the request carries the three headers and verifies; a changed byte or an old timestamp does not"
- `apps/worker/test/webhook.test.ts` › "WP-813 AC2 REQ-SEC-017 during a rotation the header holds two values, one per secret"
- `packages/domain/test/webhook-event.test.ts` › "REQ-API-016 AC5 the event type has no field for payload, tree, blob key or bytes"
- `apps/indexer/test/webhooks.test.ts` › "REQ-API-016 AC5 an event carries ids and metadata, never payload, tree, blob or bytes"

The reference verifier is the console's example (`apps/web/src/lib/webhooks.ts`) and the worker's
test verifier; the partner simulator only captures requests.

- **Result**:

### Item 4: MCP (payload opt-in and audit, no tenant id, write confirmation, audit, rate limit, hosted tokens)

- `apps/mcp/test/manifest.test.ts` › "REQ-MCP-004 AC5 no operation of the MCP manifest selects a payload field outside the allowlist"
- `apps/mcp/test/manifest.test.ts` › "REQ-MCP-004 WP-839 every payload field of the MCP server is guarded by the API, and no other"
- `apps/api/test/mcp-payload-access.int.test.ts` › "WP-839 AC2 REQ-MCP-010 with the setting off, the MCP document is refused and the console document is served"
- `apps/api/test/mcp-payload-access.test.ts` › "WP-839 AC3 REQ-MCP-010 a Viewer key is refused with the setting on"
- `apps/api/test/mcp-payload-access.test.ts` › "WP-839 AC4 REQ-MCP-010 turning the setting off makes the very next MCP request refuse"
- `packages/graphql/test/mcp-payload-access.test.ts` › "WP-839 AC3 REQ-MCP-010 an Operator gets the tree and one mcp.payload_read entry naming the field and call"
- `apps/mcp/test/tools.test.ts` › "REQ-MCP-003 REQ-SEC-001 AC4 no tool input schema has a tenant field"
- `apps/mcp/test/write-tools.test.ts` › "REQ-MCP-007 AC1 a client whose confirmation handler fails runs nothing"
- `apps/mcp/test/write-tools.test.ts` › "REQ-MCP-007 AC3 a viewer key lists no write tool, and calling one is refused before any API request"
- `apps/mcp/test/tools.test.ts` › "REQ-MCP-008 AC7 each tool call sends the tool name and a fresh call id and writes one audit entry"
- `apps/api/test/mcp-audit.int.test.ts` › "AC1 REQ-MCP-008 the first request writes one audit_event keyed by the call id"
- `apps/mcp/test/tools.test.ts` › "REQ-MCP-009 AC8 RATE_LIMITED from the API becomes a tool error that states the retry time"
- `apps/api/test/rate-limit.test.ts` › "REQ-MCP-009 a tool call at the limit is RATE_LIMITED and still writes its mcp.tool_call row"
- `apps/mcp/test/hosted-oauth.int.test.ts` › "WP-819 AC1 AC2 REQ-MCP-002 an access token of the issuer for the MCP audience starts a session and is forwarded; others get 401"
- `apps/mcp/test/hosted.test.ts` › "WP-819 AC2 REQ-MCP-002 refused tokens" › "the wrong issuer"
- `apps/mcp/test/hosted.test.ts` › "WP-819 AC3 a session bound to tenant A cannot reach tenant B"
- Hosted, on staging: runbook step G7-06.

"Every tool call has one audit entry" is judged on the tools that call the API (Q-1009); a
successful call leaves exactly one `mcp.tool_call` entry and a failed one at most one (Q-1107).

- **Result**:

### Item 5: P8 security review signed off; license and osv gates (MCP SDK included)

- Review: `docs/security/p8-review.md`, sign-off block; runbook step G7-09.
- `tools/repo-checks/test/license-check.test.ts` › "section 17 G7 item 5 WP-838 the license gate scans the MCP SDK and its license is allowed"
- `tools/repo-checks/test/license-check.test.ts` › "REQ-SEC-010 license gate reads development dependencies of the real workspace"
- `tools/repo-checks/test/osv-gate.test.ts` › "REQ-SEC-010 section 17 gate 6 fails a high finding"
- `osv-scanner` and `verify (rest)` on the release commit: runbook step G7-01.
- **Result**:

### Item 6: visual mapper property test and accessibility audit

- `packages/mapping-graph/test/property.test.ts` › "WP-830 AC3 ci.yml runs test:property with SPUR_PROPERTY_RUNS=1000 and no coverage"
- `packages/mapping-graph/test/property.test.ts` › "WP-830 AC3 the nightly workflow runs test:property with 100,000 cases in all"
- `packages/mapping-graph/test/property.test.ts` › "WP-830 AC3 generated scripts mostly have a graph and mostly run to the end"
- `apps/web/e2e/journeys/2-a11y-audit.spec.ts` › "REQ-WEB-007 AC8 @e2e-stack every section 14 screen passes axe in both themes, in one report"
- The 1,000-case CI run, the 100,000-case nightly run and the visual studio's axe test
  (`apps/web/e2e/mappings-visual.spec.ts`, both themes): runbook step G7-08.
- **Result**:

### Item 7: synchronous translate of a 100 KB document, p95 under 2 seconds on staging

- Method (sample size, document, environment, computation): runbook step G7-07 (deferred with
  G6-full, Q-1094; a local figure may be given, labelled "local indication, not staging").
- `apps/api/test/sync.test.ts` › "REQ-API-015 WP-821 AC3 the time limit answers even when the sandbox never does"
- Measured: client p50 (ms), p95 (ms), p99 (ms), max (ms), non-200 answers (count); server
  `SyncDurationMs` p95 (ms); document size and SHA-256.
- **Result**:

## Security review

| Severity | Count | Open at merge |
| --- | --- | --- |
| Critical | (n) | (n) |
| High | (n) | (n) |
| Medium | (n) | (each with its P8 backlog entry) |
| Low and info | (n) | (n) |

Reviewer decision, copied from the review's sign-off block: (decision, date)

## Automated checks on this commit

| Check | Result |
| --- | --- |
| CI on `main` at the release commit (runbook step G7-01) | (run id; each job and its conclusion) |
| `pnpm repo:check` (G7 evidence included) | |
| Nightly property run (runbook step G7-08) | |
| `pnpm test:e2e:stack` (accessibility audit) | |

### Flakes seen

(Each failure re-run alone, with the result.)

## Follow-ups

(New follow-ups found while measuring; they go in the P8 backlog follow-ups.)
