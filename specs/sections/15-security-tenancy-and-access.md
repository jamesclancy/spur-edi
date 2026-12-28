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
