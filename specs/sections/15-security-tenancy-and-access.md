# 15. Security, tenancy and access

Tenancy is enforced twice: in the application, and in each store through row-level security, tenant-prefixed keys or tenant-filtered queries. Secrets live only in Secrets Manager, scripts run sandboxed, and every change and payload view is audited.

## Role matrix

| Capability | Admin | Developer | Operator | Viewer |
| --- | --- | --- | --- | --- |
| View dashboards, lists, traces, metadata | Yes | Yes | Yes | Yes |
| Download payloads, view trees | Yes | Yes | Yes | No |
| Retry, reprocess, resend, discard, run route | Yes | Yes | Yes | No |
| Edit partners, channels, routes, rules | Yes | Yes | No | No |
| Edit grammars, mappings, code lists; publish | Yes | Yes | No | No |
| Set channel secrets | Yes | No | No | No |
| Reset counters | Yes | No | No | No |
| Users, roles, API keys | Yes | No | No | No |
| Apply config bundles | Yes | No | No | No |
| Archive and restore config items (P8) | Yes | Yes | No | No |
| Invitations, member removal, membership scopes, tenant sign-in settings (P8) | Yes | No | No | No |
| Webhook subscriptions and signing secrets (P8) | Yes | No | No | No |
| Turn on MCP payload access for the tenant (P8, CR-094) | Yes | No | No | No |
| Read payloads through the MCP server, when the tenant turned it on (P8, Q-957) | Yes | Yes | Yes | No |
| Synchronous validate (P8) | Yes | Yes | Yes | Yes |
| Synchronous translate (P8) | Yes | Yes | Yes | No |

A scoped membership (REQ-SEC-015) holds the Operator or Viewer role only, and its rows of this matrix apply only to the partners in its scope.

## Requirements

- REQ-SEC-001 Tenant isolation: RLS on every tenant table (REQ-DB-001), tenant id taken from the verified token and membership, never from client input alone. DynamoDB keys and OpenSearch queries carry the tenant id and are built only in the tracking and search packages. CI runs cross-tenant read and write tests for every repository and query path.
- REQ-SEC-002 Identity: OIDC. Cognito in AWS, with SAML or OIDC federation to enterprise identity providers. MFA policy per tenant. A tenant admin may require MFA for the tenant. When it is required, the API refuses every request by a user principal scoped to that tenant whose verified token does not state that MFA was used, with a GraphQL error of code `FORBIDDEN` whose `extensions.reason` is `MFA_REQUIRED`. API keys are not affected (REQ-SEC-005). The setting change is audited (REQ-SEC-008) (CR-041).
- REQ-SEC-003 Secrets: Secrets Manager with a KMS customer-managed key per environment. Never returned by the API, never written to logs, bundles or audit diffs.
- REQ-SEC-004 Encryption: S3 SSE-KMS, Aurora encrypted, TLS 1.2 or later on every connection.
- REQ-SEC-005 API keys are random 32-byte values shown once, stored as salted hashes, scoped, revocable, with last-used tracking.
- REQ-SEC-006 Inbound HTTP: API key or HMAC signature, optional mTLS, AWS WAF rate limits per tenant and channel.
- REQ-SEC-007 Sandbox: the escape suite (REQ-SCR-015) runs on every build. Script compile also rejects files over 1 MB.
- REQ-SEC-008 Audit: config changes, secret changes (fact only), payload downloads, resend and discard actions, role changes, counter resets, bundle imports.
- REQ-SEC-009 Personal data: EDI payloads can contain names and addresses. Retention purge, per-tenant export, and per-tenant deletion are supported.
- REQ-SEC-010 Supply chain: pinned lockfile, Dependabot version updates with a 7-day cooldown (CR-045), osv-scanner, CycloneDX SBOM per build, license allowlist (section 17).
- REQ-SEC-011 IAM: one role per Lambda, least privilege, no wildcard resources unless AWS requires them. Builder agents get no production credentials.
- REQ-SEC-012 Outbound destinations: a channel connects only to public addresses. The check applies to the address the connection is made to, after name resolution, for every connection of a channel (delivery, poll, token request, redirects, FTP data connections, `testChannel`). Loopback, link-local, private, unique-local, carrier-grade NAT, multicast, unspecified and other special-purpose ranges (RFC 6890) are refused with a typed error. Runtime `local` and `memory` allow them, so the local twins work. An operator may list extra allowed networks per environment.
- REQ-SEC-013 User email: a user's email is taken from the identity provider's ID token or userinfo endpoint, never from an access token alone. It is stored only when the provider states it is verified (`email_verified` is true); otherwise the user has no email. The email and name are refreshed at each sign-in. `inviteUser` matches verified emails only, compared without regard to case.

### P8 additions (from the P8 backlog)

These P8 requirements follow the spec owner's decisions of 2026-12-28 on Q-954 to Q-970 and CR-087 to CR-093. CR-094 (the MCP payload setting, Q-957) was approved the same day.

- REQ-SEC-014 Invitations (entry 4, Q-965): an invitation token is 32 random bytes, sent only in the email link, stored as a hash, single use, and expires after 7 days. Accepting needs a signed-in user whose verified email (REQ-SEC-013) equals the invited email, compared without regard to case, and who signed in through the platform's own sign-in or through the inviting tenant's identity provider (REQ-SEC-016), never through another tenant's provider. Wrong, used, revoked and expired tokens get the same answer. Invitation emails are limited per tenant per day.
- REQ-SEC-015 Scoped memberships (entry 4, CR-090, Q-966): a membership may name partners and partner groups. The `Principal` then carries the resolved partner ids, and every read and action is limited to artifacts whose sender or receiver partner is in scope; artifacts with no known partner are out of scope. Scoped members read only their partners among config items and none of channels, routes, rules, grammars, mappings, code lists, counters, audit or admin data. The search, stats, trace, artifact and action paths apply the scope in the query, never by filtering a page afterwards. CI runs cross-scope read and action tests for every query path, as REQ-SEC-001 does for tenants.
- REQ-SEC-016 Tenant identity providers (entry 4, CR-091, Q-967): an Admin may connect one SAML or OIDC provider for the tenant and claim email domains for it after proving control by a DNS TXT record. Sign-in offers that provider for a verified domain. A user who signs in through a tenant's provider can use memberships of that tenant only. Provider changes go through `packages/adapters-aws` and are audited without secrets.
- REQ-SEC-017 Webhook security (entry 6, Q-962): every webhook delivery is an HTTPS POST under runtime `aws` that passes REQ-SEC-012 at connect time, follows no redirects, times out after 5 seconds and reads at most 4 KiB of the response. Each request is signed with HMAC-SHA256 over the timestamp and body with a per-subscription secret from the SecretStore; during a rotation both the old and new signatures are sent for 24 hours. Receivers can reject replays older than 5 minutes by the signed timestamp.
- REQ-SEC-018 MCP server (entry 8): REQ-MCP-002 to REQ-MCP-010 hold. Tool results never contain secrets, contain payload content only under REQ-MCP-010, and no write runs on the model's request alone.
