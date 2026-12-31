# Security review for v1.2 (P8, Gate G7)

Section 17 G7 item 5 asks for a signed-off P8 security review with no open high or critical
finding. This document is that review. It covers the entry points and trust boundaries P8 added
(WP-801 to WP-843), the data flows that may carry payload content, and the findings, each with a
severity and a status. It follows the pattern of the [v1.0 review](v1-review.md) (WP-608c): that
document's REQ-SEC-001 to REQ-SEC-013 table still holds; this one adds REQ-SEC-014 to REQ-SEC-018
and REQ-MCP-001 to REQ-MCP-010.

How it was done: a read of the code on `main` at `e2bfa2e` (2026-12-31), not of the spec, for each
entry point below, with the tests that prove each control. Nothing was run against AWS (G6-full is
deferred, CR-131); the staging checks are steps of [the G7 runbook](../runbooks/g7-verification.md).
Follow-ups already on the [P7 backlog](../../specs/backlog/P7.md) or in the
[P8 backlog follow-ups](../../specs/backlog/P8.md) are referenced and not reported again.

Each evidence item names a test file in backticks, then `›` and the test name in double quotes.
`tools/repo-checks/src/g7-evidence-check.ts`
runs in `pnpm repo:check` (CI, `verify (rest)`) and fails when a cited file is gone, a cited name
is not the title of a test or describe declaration in it, a cited test is skipped, or the file
holds `.only(`; it also fails when a high or critical finding below is not fixed or is fixed with
no test cited, or a medium one has no P8 backlog entry (WP-838 AC3).

## Severity scale

- **Critical**: a person outside a tenant reads or changes its data, or gets a secret, with no
  precondition.
- **High**: the same from inside the tenant across a boundary the spec draws (role, partner scope,
  payload opt-in), or a secret is returned to anyone; or an outage any user can cause.
- **Medium**: a control the spec asks for is missing or can be sidestepped by a trusted role, or an
  availability problem a trusted role can cause; no data crosses a tenant.
- **Low**: defence in depth, bounded resource use, or a gap in evidence rather than in code.
- **Info**: by design or already accepted; recorded so the sign-off sees it.

## Threat model

Actors: an anonymous internet client; a signed-in user with no membership in the tenant; members
by role (Viewer, Operator, Developer, Admin) and scoped members (Operator or Viewer limited to
partners, REQ-SEC-015); a tenant's own identity provider (trusted for its tenant only); a
webhook receiver and its DNS (untrusted); an AI assistant and its model (untrusted, steerable by
partner text); trading partners, whose text reaches file names, refs and validation messages.

Assets: tenant documents and payloads, envelope and channel secrets, webhook secrets and URLs,
invitation tokens, memberships, API keys, the audit trail.

## Entry points

### Synchronous endpoints

`POST /sync/{tenant}/validate` and `POST /sync/{tenant}/translate` (WP-821) take a raw document
with an API key or bearer token. The handler checks, in order: method, declared length (413 before
authentication over 1 MiB), the principal with the tenant forced from the path (a non-member gets
404), roles (scoped members refused; validate Viewer and above, translate Operator and above), the
MCP payload setting for an MCP-identified request (CR-094), the `sync:` rate bucket (60 a minute),
then a streamed body cap. Translate runs the dry-run engine path on scratch stores against a
10-second budget; nothing is stored or delivered, and the log line holds tenant, endpoint,
outcome, status and duration only.

- `apps/api/test/sync.test.ts` › "WP-821 AC3 a declared length over 1 MiB answers 413 before authentication"
- `apps/api/test/sync.test.ts` › "WP-821 AC3 a streamed body without a length is cut off at the limit, not read to the end"
- `apps/api/test/sync.test.ts` › "REQ-API-015 WP-821 AC3 the time limit answers even when the sandbox never does"
- `apps/api/test/sync.test.ts` › "REQ-SEC-001 WP-821 AC4 a key of tenant A on tenant B answers 404"
- `apps/api/test/sync.test.ts` › "WP-821 AC4 a viewer may validate and gets 403 on translate"
- `apps/api/test/sync.test.ts` › "REQ-SEC-015 WP-821 a scoped member is refused on both endpoints"
- `apps/api/test/sync.test.ts` › "REQ-API-014 WP-821 AC5 the 61st call in a minute answers 429 with Retry-After"
- `apps/api/test/sync.test.ts` › "CR-094 WP-821 an MCP request translates only when the tenant turned payload access on"
- `apps/api/test/sync.test.ts` › "WP-821 AC6 no log line, metric or stored item holds the body or the outputs"

Findings: P8-F01 (envelope passwords in outputs, fixed by WP-838b), P8-F12, P8-F20, P8-F21, P8-F24.

### Hosted MCP

The hosted server (`apps/mcp`, WP-819, WP-820) is a Lambda behind a regional REST API with its own
web ACL (per-IP rule and managed rules) and stage throttling; it is off unless `mcp.enabled` is set
(Q-956). It checks a present `Origin` against the allowlist, then the OAuth access token: JWKS
signature with asymmetric algorithms only, issuer, `exp` and `nbf`, audience (or `client_id`),
`token_use`, no ID tokens, a required scope, raw API keys refused. A session is bound to the
token's subject and to one tenant confirmed through `me`; session ids are 32 random bytes; sessions
are capped per process and per subject; the protocol version is pinned at `initialize`. The
function holds no AWS data permission and calls the public API with the caller's token.

- `apps/mcp/test/hosted-oauth.int.test.ts` › "WP-819 AC1 AC2 REQ-MCP-002 an access token of the issuer for the MCP audience starts a session and is forwarded; others get 401"
- `apps/mcp/test/hosted.test.ts` › "WP-819 AC3 a session bound to tenant A cannot reach tenant B"
- `apps/mcp/test/hosted.test.ts` › "WP-819 deliverable 3 no tenant named, or one the caller has not joined, starts no session"
- `apps/mcp/test/hosted.test.ts` › "WP-819 AC5 the 61st tool call in a minute in one session is refused with the retry time"
- `apps/mcp/test/stdio.test.ts` › "REQ-MCP-001 AC2 a client that asks for another protocol version is refused, and so are its tool calls"

Findings: P8-F03 (write tools on Lambda), P8-F10, P8-F11, P8-F14.

### Webhook delivery

An Admin subscribes tenant URLs (WP-811); the indexer turns tracking changes into metadata-only
events on a webhook queue (WP-812); `job-webhook` delivers them (WP-813). The URL and the secret
live only in the SecretStore under server-made refs and are never returned after creation. Every
connection goes through the checked lookup and connector: public addresses only after resolution,
literals checked before the socket, https only under `aws`, no redirects, a 5-second timeout and
a capped answer; the body is signed with HMAC-SHA256 over id, timestamp and body, with two
signatures during a 24-hour rotation. The delivery log keeps status and a typed code only.

- `apps/worker/test/webhook.test.ts` › "WP-813 AC3 REQ-SEC-012 every special-purpose range is refused at connect, logged refused, not retried"
- `packages/channels/test/webhook-client.test.ts` › "WP-713 AC13 REQ-SEC-012 DNS rebinding: public at check time, private at connect time, is refused"
- `apps/worker/test/webhook.test.ts` › "WP-813 AC3 a 3xx answer is not followed and is retried"
- `packages/channels/test/webhook-client.test.ts` › "WP-813 AC5 REQ-SEC-017 a slow endless answer is read up to 4 KiB, then the connection closes"
- `apps/worker/test/webhook.test.ts` › "WP-813 AC2 REQ-SEC-017 during a rotation the header holds two values, one per secret"
- `packages/domain/test/webhook-event.test.ts` › "REQ-API-016 AC5 the event type has no field for payload, tree, blob key or bytes"
- `apps/api/test/webhooks.int.test.ts` › "REQ-SEC-005 REQ-SEC-017 WP-811 AC3 shown once; a second rotation keeps the oldest secret"
- `apps/api/test/webhooks.int.test.ts` › "REQ-SEC-012 WP-811 AC2 http is refused under aws and accepted otherwise"

Findings: P8-F04 to P8-F09.

### Invitation links

`inviteUser` for an unknown email creates an invitation and mails `/invite/<token>` (WP-804,
WP-805). The token is 32 random bytes, stored as a hash, compared in constant time and re-checked
under the row lock; accepting needs a signed-in user whose verified email matches, bound to the
inviting tenant if signed in through a tenant provider; every refusal is the same `NOT_FOUND`.
The link base comes from deployment config, not the `Host` header; `/invite` pages send no
referrer; emails are capped per tenant per UTC day.

- `apps/api/test/invitations.int.test.ts` › "WP-804 AC3 AC4 wrong, revoked and expired tokens, no verified email and another email get one NOT_FOUND"
- `apps/api/test/invitations.int.test.ts` › "WP-804 AC3 AC4 the invited user previews, accepts once and gets the invited role"
- `packages/db/test/invitations.int.test.ts` › "WP-804 AC3 REQ-SEC-014 two concurrent accepts of one invitation: exactly one wins"
- `packages/graphql/test/identity-provider-binding.test.ts` › "WP-810 AC2 a user of another tenant provider gets the same NOT_FOUND on preview and accept"
- `apps/api/test/invitations.int.test.ts` › "WP-804 AC6 the 101st invitation email of a tenant in one UTC day is a UserError and sends nothing"
- `apps/api/test/invitations.int.test.ts` › "WP-804 AC7 REQ-SEC-001 another tenant admin cannot list, resend or revoke"

Findings: P8-F02 (invitations outlive their inviter).

### Sign-in discovery

`signInOptions(email)` (WP-809, WP-810) is anonymous. A definer function answers a provider name
only for a verified domain whose provider is enabled, with one lookup and one answer shape for any
input, in a shared anonymous rate window; the console falls back to the platform sign-in when it
gets nothing.

- `apps/api/test/sign-in-options.test.ts` › "WP-809 AC4 REQ-SEC-016 answers without credentials: a name or null, the same shape"
- `packages/db/test/identity-providers.int.test.ts` › "WP-809 AC4 REQ-SEC-016 discovery answers only a verified domain whose provider is enabled"
- `apps/web/test/sign-in.test.tsx` › "WP-810 AC4 an email of a verified, enabled domain goes to its provider with the hint"

Findings: P8-F17.

## Trust boundaries

### Tenant identity providers

An Admin connects one SAML or OIDC provider (https only, no user info; Cognito fetches the
metadata, so Spur makes no request to it) and claims domains by a DNS TXT value of 32 random
bytes; one tenant at a time may hold a domain. A user who signs in through a tenant provider is
bound to that tenant: the pre-token trigger reads the provider only from `identities`, the token
verifier refuses a tenant username without a matching claim, and the API filters memberships to
the bound tenant. Provider changes go through `packages/adapters-aws` under an advisory lock and
are audited without secrets. The WP-810b reconcile restores enabled tenant providers on the
console client after an auth-stack deploy or every 15 minutes; staging step G7-03 checks it.

- `apps/api/test/auth-binding.test.ts` › "WP-810 AC1 a token of acme provider is FORBIDDEN on globex, and me lists acme only"
- `apps/api/test/auth-binding.test.ts` › "WP-810 AC1 a malformed tenant provider name reaches no tenant (fail closed)"
- `packages/adapters-aws/test/pre-token-provider.test.ts` › "WP-810 AC5 the name comes only from identities: other attributes and earlier claims are ignored"
- `apps/api/test/identity-providers.int.test.ts` › "WP-809 AC3 AC4 a domain verifies only with the TXT value; discovery needs it verified and enabled"
- `packages/db/test/identity-providers.int.test.ts` › "WP-809 AC3 REQ-SEC-016 a domain verified by tenant A cannot be verified by tenant B"
- `apps/api/test/identity-providers.int.test.ts` › "WP-810b AC1 AC2 REQ-SEC-016 a reset client list gets every enabled tenant provider back, no disabled one"

Findings: P8-F15, P8-F16, P8-F19. The binding is what keeps a tenant provider that asserts
someone else's email (section 20) inside its own tenant.

### Scoped memberships

A scoped membership (WP-806 to WP-808) holds Operator or Viewer only (a database constraint and the
repository check). The scope is resolved on every request into the principal's partner ids.
Typed wrappers over every source fail closed at compile time; a schema guard refuses config,
admin and audit fields before resolvers run; search, stats, trace, artifact and bulk action paths
put the partner terms in the query, and bulk actions answer `NOT_FOUND` for out-of-scope ids.
Member removal (WP-803, WP-841, WP-841b) deletes the membership and revokes the member's keys in
one transaction, and every request re-reads membership and role.

- `packages/graphql/test/member-scope.test.ts` › "REQ-SEC-015 WP-807 AC5 classifies every query, mutation and reachable object field"
- `apps/api/test/cross-scope.test.ts` › "REQ-SEC-015 REQ-API-004 WP-806 AC3 a mixed list acts only on the in-scope id, with NOT_FOUND at the others"
- `apps/api/test/remove-member.int.test.ts` › "WP-803 AC3 a removed developer loses tenant access on the next request"
- `apps/api/test/revoke-keys-on-removal.int.test.ts` › "WP-841 AC1 REQ-API-013 REQ-API-008 removing a member with three keys revokes the two live ones at the removal time and audits each"

Known and tracked (P7 backlog, 2026-12-30): `partnerScopeOf` treats a missing membership as
whole-tenant (a small fail-open race); nested object fields with no scope class are caught only by
the schema-walk test. Findings: P8-F18, P8-F22 (evidence gaps).

### Assistant tool calls

The model is untrusted and may be steered by partner text (section 20). Every tool call is one
persisted operation from the MCP manifest with the tool name and a fresh call id, audited by the
API as `mcp.tool_call` (tool, operation, outcome; never variables). Tool inputs are strict UUID or
length-limited schemas; no tool takes a tenant id or a credential. Partner text is returned only
inside a fenced data block. Writes are limited to retry, reprocess and resend, need Operator and a
human confirmation through form elicitation that the model can neither see nor answer, and the API
checks the role again.

- `apps/mcp/test/tools.test.ts` › "REQ-MCP-003 REQ-SEC-001 AC4 no tool input schema has a tenant field"
- `apps/mcp/test/tools.test.ts` › "REQ-MCP-006 AC6 a file name with instruction-like text appears only inside the data block"
- `apps/mcp/test/write-tools.test.ts` › "REQ-MCP-007 AC1 a client whose confirmation handler fails runs nothing"
- `apps/mcp/test/write-tools.test.ts` › "REQ-SEC-018 instructions in artifact data and partner names never reach the confirmation, and never run a write"
- `apps/mcp/test/write-tools.test.ts` › "REQ-MCP-007 AC3 defence in depth: the API itself answers a viewer key FORBIDDEN"
- `apps/mcp/test/tools.test.ts` › "REQ-MCP-008 AC7 each tool call sends the tool name and a fresh call id and writes one audit entry"

Known and tracked: MCP error text outside the data block (P8 backlog, #411); `retryArtifacts` and
`reprocessArtifacts` audit parity (P7 backlog, Q-1038). Findings: P8-F13.

### MCP payload access

The API identifies an MCP request itself, by any of three signals: MCP headers, an MCP manifest
document (by hash, APQ hash or text), or a token of the MCP app client. The ten payload fields of
REQ-MCP-004 are wrapped on the schema type, so every path to them is guarded: on an MCP request the
tenant setting is read once per request (a failed read refuses), then the role must be Operator or
above, then the field's own checks run, then an `mcp.payload_read` audit entry is written before the
value leaves (a failed audit write returns nothing). The MCP server cuts payload text at 256 KiB
and keeps presigned URLs to itself.

- `apps/mcp/test/manifest.test.ts` › "REQ-MCP-004 AC5 no operation of the MCP manifest selects a payload field outside the allowlist"
- `apps/mcp/test/manifest.test.ts` › "REQ-MCP-004 WP-839 every payload field of the MCP server is guarded by the API, and no other"
- `apps/api/test/mcp-payload-access.int.test.ts` › "WP-839 AC2 REQ-MCP-010 with the setting off, the MCP document is refused and the console document is served"
- `apps/api/test/mcp-payload-access.test.ts` › "WP-839 AC4 REQ-MCP-010 turning the setting off makes the very next MCP request refuse"
- `packages/graphql/test/mcp-payload-access.test.ts` › "WP-839 AC3 when the audit write fails, the payload is not returned"
- `apps/mcp/test/payload-tools.test.ts` › "REQ-MCP-010 AC3 a 1 MiB text file is cut at 256 KiB with its full size stated, and the URL appears nowhere"

Findings: P8-F12. Note (info): the guard is a closed list of ten fields; a new field that carries
payload passes until both lists are updated, which the manifest contract test makes a reviewed
change.

## Payload data flows

Flows that may carry payload content, and the rule that governs each:

| Flow | Carries payload? | Rule |
| --- | --- | --- |
| MCP payload tools (`get_document_tree`, file content) | Yes, only with `mcpPayloadAccess` on and Operator or above, audited, at most 256 KiB | REQ-MCP-010 |
| MCP read and write tools other than the payload tools | Never; partner text only in the data block | REQ-MCP-004, REQ-MCP-006 |
| Sync translate and validate answers | Yes, to the caller, of the document the caller sent; an MCP-identified caller needs the setting on | REQ-API-015, CR-094; see P8-F01, P8-F12 |
| Webhook events and the delivery log | Never: metadata and typed codes only | REQ-API-016, REQ-SEC-017 |
| Payload viewer (WP-842) | Yes, in the browser, from a presigned URL fetched without credentials, rendered as text | REQ-SEC-008 (download audit) |
| Audit entries (`mcp.tool_call`, `mcp.payload_read`) | Never: tool, operation, field, outcome | REQ-MCP-008 |
| Logs and metrics of every P8 component | Never | AGENTS.md, WP-821 AC6, WP-820 AC5 |
| Clones and new partner from a model (WP-827, WP-828) | Never; secrets and write-only fields are dropped | REQ-CH-004 |

## Outside WP-838's list

WP-838 names the entry points and trust boundaries above. Four other P8 surfaces are not in its
list. The first round of this review did not cover them. A short read was added after the PR #33
review, on the merged code; it is not a full review, and it found nothing new.

- **WP-802 secret deletion**: looked at briefly. `deleteWebhookSecret` (`packages/graphql/src/webhooks.ts`)
  and the alert-rule cleanup (`packages/graphql/src/alert-rules.ts`) delete a ref only under the
  caller's own `webhook/<tenant>/` or `alert/<tenant>/` prefix and log a foreign ref without
  deleting it. The worker side is P8-F06.
- **WP-822 archive and restore**: looked at briefly. `archiveConfigItem` and `restoreConfigItem` need
  the developer scope (`packages/graphql/src/schema/archive.ts`) and run under the tenant
  (`apps/api/src/sources/archive.ts`), with an audit entry holding the archive state only. Bundle
  import that restores archived items was not looked at.
- **WP-829 go-live checklist**: looked at briefly. It is read-only and computed from existing
  queries (WP-829), so it adds no mutation and no new data.
- **WP-842 payload viewer**: looked at briefly, beyond its row in the flow table. Each load goes
  through `Artifact.downloadUrl` (Operator scope, audited) with no retries or cache reuse
  (`apps/web/src/components/payload/payload-viewer.tsx`), and the component sets no HTML from the
  payload.

## Findings

Status: **Fixed** (in this PR, or by the named work package), **Tracked** (an entry in the P8
backlog follow-ups), **Accepted** (by an earlier decision, named). No high or critical finding is
open: P8-F01, the one high finding, is fixed by WP-838b (PR #38).

| Id | Severity | Area | Finding | Status |
| --- | --- | --- | --- | --- |
| P8-F01 | High | Sync endpoints | Translate outputs were built with the real SecretStore, so an EDIFACT profile's recipient reference and application passwords appeared in the answer. An Operator (or an Operator key) could read these write-only secrets (REQ-CH-004) for any route with a body they chose, with no audit row and no principal in the log line (`apps/api/src/sync.ts`, `packages/engine/src/envelope/step.ts`). `dryRunRoute` did the same for Developers since WP-504c. Rated high by the reviewer, agreed by the spec owner on 2026-12-31. Both paths now run over a read-only placeholder store, the `placeholders: true` label is accurate again, and the sync log line names the principal kind. | Fixed by WP-838b (PR #38): `apps/api/test/sync.test.ts` › "REQ-CH-004 WP-838b AC1 AC3 envelope passwords in the outputs are placeholders, never the stored values"; `apps/api/test/dry-run.test.ts` › "REQ-CH-004 WP-838b AC2 AC3 envelope passwords in the preview are placeholders, never the stored values"; `apps/api/test/placeholder-secrets.test.ts` › "REQ-CH-004 WP-838b AC4 every reference reads as the placeholder, fit for an envelope"; `apps/api/test/placeholder-secrets.test.ts` › "REQ-CH-004 WP-838b AC4 writes and deletes refuse". Remaining: P8 backlog "Low findings of the P8 security review" (P8-F24) |
| P8-F02 | Medium | Invitation links | Pending invitations outlive the removal or demotion of the admin who sent them: `removeMember` touches the membership and keys only (`apps/api/src/sources/admin.ts`). An admin about to be removed can invite an address they control as Admin and come back within 7 days. Other admins see and can revoke the invitation, and it is audited. | Tracked: P8 backlog "Revoke an admin's pending invitations when they are removed or demoted" |
| P8-F03 | Medium | Hosted MCP | Write tools cannot finish on the hosted Lambda: the confirmation request goes out on the `tools/call` response stream, which `hosted-lambda.ts` buffers whole, so the human never sees it and the call hangs until the function timeout; the answer would also need a second request to reach the same instance. Nothing runs without confirmation, but any Operator can hold an instance until the timeout and drop the sessions on it. No hosted test exercises elicitation. | Tracked: P8 backlog "Hosted MCP write tools on Lambda" |
| P8-F04 | Low | Webhook delivery | The 4 KiB answer cap is per socket chunk (undici `dump` stops after the limit is passed), and response headers are capped only by undici's default (about 16 KiB). Nothing is kept or logged. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F05 | Low | Webhook delivery | Webhooks use the operator's channel allowlist (`SPUR_CHANNEL_ALLOWED_NETWORKS`), so networks opened for partners on a private link are reachable by any tenant admin's webhook. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F06 | Low | Webhook delivery | The worker reads a subscription's secret ref without checking its `webhook/<tenant>/` prefix, and its role can read every `webhook/*` secret. Refs are only made by the server today. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F07 | Low | Webhook delivery | An enqueue failure in the indexer retries from the failed record, delaying later index updates on the shard during an SQS outage; after the retry limit the records go to the DLQ and their events are lost. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F08 | Low | Webhook delivery | `job-webhook` concurrency is shared by all tenants: one tenant with many slow receivers can delay others' deliveries (not processing). `sendTestWebhook` is not audited. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F09 | Info | Webhook delivery | A second rotation inside the 24-hour window drops the middle secret at once (as Q-962 decided). The test verifier accepts future timestamps; the console example does not. | Accepted: Q-962 |
| P8-F10 | Low | Hosted MCP | The per-subject call budget is per Lambda instance, so N warm instances allow N times the limit; `resources/read` is not counted. The API's own per-principal limit and the WAF still bound it. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F11 | Low | Hosted MCP | After a pinned `initialize`, the `mcp-protocol-version` header of later requests is not compared with the pinned version (the SDK accepts any version it supports); the session itself stays pinned. No hosted test sends a wrong version. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F12 | Low | MCP payload access | `/sync/{tenant}/translate` on an MCP-identified request checks the setting and the role but writes no `mcp.payload_read` entry and has no 256 KiB cap. The MCP server never calls it, and the output is a translation of the caller's own input. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F13 | Info | Assistant tool calls | Calls refused inside the MCP server (a declined confirmation, a client without elicitation, a schema refusal, the hosted rate limit) write no `audit_event`, so a declined write, a likely injection signal, leaves no server-side trace. Q-1009 and Q-1107 scope REQ-MCP-008 to calls that reach the API. | Accepted: Q-1009, Q-1107 |
| P8-F14 | Low | Hosted MCP | Redacting the caller's token from results costs about result length times token length on the hosted server (the token is a whole JWT): CPU time on large payload results. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F15 | Low | Tenant identity providers | A verified domain is never checked again: a tenant that once proved control keeps the claim after the domain lapses or changes owner. The effect stays inside the bound tenant. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F16 | Low | Tenant identity providers | After a tenant disables its provider or loses a domain, its bound users keep their stored emails until the next daily refresh, and another tenant's `inviteUser` can match them (no access is gained; the membership is unusable because of binding). | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F17 | Info | Sign-in discovery | The anonymous `signInOptions` window is shared by the deployment; using it up turns SSO discovery into the platform sign-in for everyone (fail safe). Discovery's provider name decodes to the tenant id, which is not a secret. | Accepted: SPEC-Q-1065 |
| P8-F18 | Info | Scoped memberships | A request over its rate limit still runs full authentication, since the limiter needs the principal; the WAF bounds it. | Accepted: Q-960 |
| P8-F19 | Info | Tenant identity providers | Tenant providers are offered on the shared console client, so anyone can start a flow through any tenant's provider; binding contains it. | Accepted: Q-1067 |
| P8-F20 | Low | Sync endpoints | Validate has no time budget of its own (only translate races the 10-second budget); a translate past its budget keeps using CPU in the Lambda container, which can slow the next request and the p95 of G7-07. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F21 | Low | Sync endpoints | The sync paths are not in the shared cross-scope harness (`apps/api/test/cross-scope-paths.ts`); they are covered by dedicated tests in `apps/api/test/sync.test.ts`. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F22 | Low | Scoped memberships | Evidence gaps, no product bug: no enumerated cross-tenant suite for the new P8 operations (coverage is spread over files); `setMemberScope` by another tenant's admin is tested only on the mock; no bearer user is sent over the rate limit end to end; the wrong-issuer and expired-token cases of the hosted server have only a template title; the no-tenant-field test lists tools as a Viewer, so it does not see the write and payload tools. | Tracked: P8 backlog "Low findings of the P8 security review" |
| P8-F23 | Low | Licenses | No test named the MCP SDK in the license gate (G7 item 5). | Fixed in this PR: `tools/repo-checks/test/license-check.test.ts` › "section 17 G7 item 5 WP-838 the license gate scans the MCP SDK and its license is allowed" |
| P8-F24 | Low | Sync endpoints | Follow-ups of the P8-F01 fix (WP-838b): sync translate and validate calls still write no audit row (the log line now names the principal kind, never its id), and the doc comment on `DryRunDeps.scratch` in `packages/engine/src/dry-run/index.ts` still says its secrets "may be the real ones" where it should say a caller that returns outputs must pass placeholders. | Tracked: P8 backlog "Low findings of the P8 security review" |

Why P8-F01 is high: the scale above rates high any secret returned to anyone, and REQ-CH-004 says
the API never returns secrets. The audited download of a delivered file does not cover routes that
never sent one, and the sync call left no audit row. The reviewer raised it from medium, the spec
owner agreed on 2026-12-31, and WP-838b fixed it before this review merged.

## Open risks

- **Staging conditions deferred** (Q-1094, CR-131): holdout set D on staging and the synchronous
  translate p95 on staging wait for G6-full; the G7 report may recommend at most a partial pass.
- **Hosted MCP stays off** until P8-F03 is fixed or write tools are turned off on the hosted
  server; the stdio server is unaffected (Q-956: off by default, on after this review).
- **Tenant SSO in real environments** depends on the WP-810b reconcile (step G7-03).
- **Set E results** come from the integrator, outside the repository (item 1 of the G7 report).

## Sign-off

The reviewer reads this document and the G7 report, watches the runbook steps marked as security
checks, and records the decision here in the pull request that adds the G7 report.

- Reviewer:
- Date:
- Decision: (approved / approved with listed exceptions / not approved)
- Severity changes made by the reviewer:
- Exceptions accepted, each with its owner and due date:
