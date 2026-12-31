# Access management

This page is for tenant Admins. It explains who can use your tenant and what each person may do:
the four roles, email invitations, role changes, removing a member, memberships limited to some
partners, API keys for scripts, and the rate limits every caller shares. How people sign in, your
own identity provider and the MFA requirement are on the [sign-in](sign-in.md) page.

Everything here is on the **Admin > Users** and **Admin > API keys** screens, which only Admins
open. The examples use invented people and the tenant `acme`; every address is an `example.com`
name and every key or token is visibly fake.

## Roles

A person belongs to a tenant through a **membership**, and each membership has one role: Admin,
Developer, Operator or Viewer. Each role can do everything the roles below it can, and more. One
person can be a member of several tenants, with a different role in each.

### What each role may do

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
| Archive and restore config items | Yes | Yes | No | No |
| Invitations, member removal, membership scopes, tenant sign-in settings | Yes | No | No | No |
| Webhook subscriptions and signing secrets | Yes | No | No | No |
| Turn on MCP payload access for the tenant | Yes | No | No | No |
| Read payloads through the MCP server, when the tenant turned it on | Yes | Yes | Yes | No |
| Synchronous validate | Yes | Yes | Yes | Yes |
| Synchronous translate | Yes | Yes | Yes | No |

Only an Admin can publish a mapping while its test cases fail; the console asks for a reason and
the audit log keeps it. Every role reads the config screens, including **Counters and state**;
Viewers and Operators see them read-only.

A membership limited to some partners holds the Operator or Viewer role only, and its rows of this
table apply only to those partners. See [partner-scoped memberships](#partner-scoped-memberships).

The synchronous API and the MCP server have no screen; they are described in
[the synchronous API](../integrate/sync-api.md) and [the MCP server](../integrate/mcp.md). The
switch for MCP payload access, **Allow MCP payload access for Operators and above**, is on
**Admin > Users**.

## Invite people by email

On **Admin > Users**, **Invite a user** takes an email address and a role, for example
`dana.reyes@acme.example.com` as an Operator. What happens next
depends on whether the person already uses Spur:

- Someone who has signed in to Spur before, with that address as their verified email, joins at
  once with the role you chose. No email is sent.
- Anyone else gets an email with a link. The link works once, for 7 days, and only for someone who
  signs in with that email address.

Spur matches addresses only against a **verified email**, the address the identity provider states
it has checked, compared without regard to case. A user whose provider does not state that their
email is verified has no email in Spur and cannot be matched or accept an invitation.

An invitation link looks like this (the token is 43 characters long; this one is fake):

```text
https://console.example.com/invite/EXAMPLE-not-a-real-invitation-token-0000
```

The person opens the link, signs in, sees the tenant name, the role and the expiry, and accepts.
They must sign in with the platform sign-in, or with your tenant's own identity provider if you set
one up; an account from another tenant's provider cannot accept your invitation. A wrong link, a
link already used, a revoked link, an expired link and a signed-in user with another email all get
the same answer, so the page never tells anyone which of those it was:

> This invitation cannot be used. An invitation works once, for a limited time, and only for the
> email address it was sent to. Ask an administrator of the tenant for a new one.

Behind that message the API answers `NOT_FOUND` (see [error codes](../reference/errors.md#NOT_FOUND)).

### Pending invitations

Below the form, **Pending invitations** lists each invitation that has not been accepted, with its
email, role, scope, who sent it and when it expires. An expired one is marked **Expired**.

- **Resend** sends a new link with a new 7-day lifetime. The old link stops working.
- **Revoke** asks you to confirm, then voids the link in the email.

An address can have only one pending invitation: inviting it again answers that it already has
one, so resend or revoke it instead. Once an invitation has expired, a new invite replaces it.

Each tenant can send at most 100 invitation emails per UTC day, counting resends. The next invite
that day is refused with a message on the email field and sends nothing. Invitations, resends,
revocations and acceptances are all audited, and the token itself is never stored, logged or
audited; only a hash of it is kept.

## Change a role

On **Admin > Users**, pick the new role in the **Change role** column. A dialog names the member,
their current role and the new one; the change is made only when you confirm. It is audited with
the old and the new role and applies from the member's next request, without signing them out.

The last Admin of a tenant cannot demote themselves: the API refuses, and nothing changes. Make
someone else an Admin first.

A member's API keys follow their role. A key never acts above its creator's current role, so
demoting someone narrows their keys at once (see [API keys](#api-keys)).

## Remove a member

**Remove** on a member's row asks you to confirm, naming the member. When you confirm:

- the member loses access to the tenant on their next request;
- every API key they created in this tenant is revoked at once, and each revocation is audited;
- the removal itself is audited.

The tenant always keeps an Admin. The console hides **Remove** where removing the member could
leave no Admin, and the API refuses to remove the last Admin and changes nothing.

Revoked keys never come back. If you later invite the same person again, even as an Admin, their
old keys stay revoked; they create new keys if they need them. A key that a member is creating at
the moment they are removed is either refused or revoked with the others; it never survives.

Invitations a removed Admin sent stay pending until they expire. Check **Pending invitations**
after removing an Admin, and revoke any you do not want.

## Partner-scoped memberships

A membership can be limited to some partners. This suits people outside your company, such as a
partner's own operations staff or an outsourced support desk, who should see the traffic of one
partner and nothing else.

- The scope names partners, partner groups, or both. A group counts with the partners it holds when
  the request is made, so adding a partner to the group widens the scope.
- Only the Operator and Viewer roles can be scoped. The console turns off Admin and Developer in the
  role choice once you pick a partner, and the API refuses a scope with the Admin or Developer role.
- Set or change a scope with **Edit scope** on the member's row; clearing every partner and group
  makes the membership whole-tenant again. An invitation can carry a scope too: choose partners
  under **Partner scope** in the invite form, and the person joins with that scope.
- A change applies from the member's next request. Scope changes are audited with the scope before
  and after.

A scope that names partners that no longer exist resolves to no partner at all; such a member is
refused on every request until you fix the scope. A scope can hold at most 500 partners once its
groups are counted.

### What a scoped member sees

A scoped member sees only files and documents whose sender or receiver is one of their partners.
These are the screens they can open:

| Screen | What it shows them |
| --- | --- |
| Dashboard | Counts and charts of their partners' traffic only |
| Errors | Errors of their partners' files and documents (Operators only, as for any member) |
| Inbound | Files received from their partners |
| Documents | Documents to or from their partners |
| Outbound | Files sent to their partners |
| Trace | Traces of their partners' files, without the steps of other partners |
| Partners | Their own partners, read-only |

A scoped Operator can download payloads, view trees, and retry, reprocess, resend and discard
their partners' items, as the role table allows.

### What a scoped member does not see

- No channels, routes, translation rules, grammars, mappings, code lists, counters, audit log or
  other admin data. The navigation leaves those screens out, and the API refuses them.
- No **Runs** screen: runs carry no partner, so the API refuses them to a scoped member.
- No files or documents with no known partner, such as a file that failed before its envelope was
  read.
- No actions that are not tied to one of their items: running a route, submitting an inbound file,
  resending through a chosen channel, archiving, and the synchronous API are refused.

When a scoped member acts on a list of items, only their own items are acted on; each other item
answers `NOT_FOUND`, as if it did not exist. An API key created by a scoped member is limited in
the same way as its creator.

## API keys

Scripts, the `spur` command line and other systems use **API keys**. On **Admin > API keys**,
**Create API key** asks for a name and one or more scopes (Admin, Developer, Operator, Viewer).

- The secret is shown once, in a dialog with **Copy secret**. Spur stores only a hash of it, so
  nobody can show it again. Copy it before you close the dialog.
- A key acts with the lower of its highest scope and its creator's current role. A key with the
  Admin scope made by someone who is now a Developer acts as a Developer. A key whose creator has
  left the tenant, or with no role among its scopes, signs nobody in.
- **Revoke** stops the key at once. Requests with it fail from then on, and a revoked key cannot be
  restored.
- The list shows who created each key and when it was **Last used** (**Never** for an unused key).

A program sends the key in the `x-api-key` header, or as `Authorization: Bearer` followed by the
key. The `spur` command line reads it from the environment, never from a flag, so it stays out of
your shell history:

```sh
export SPUR_API_KEY=spur_EXAMPLE-not-a-real-key-000000000000
export SPUR_API_URL=https://api.test.example.com
spur config pull --all --out acme-config.zip
```

See [configuration promotion](../promotion.md) for what the command line does. Keep keys out of source control and logs; Spur itself never logs them. The MFA requirement does not
apply to API keys (see [sign-in](sign-in.md#require-multi-factor-sign-in)).

## Rate limits

Every caller is limited per minute, in fixed one-minute windows:

| What is counted | Default limit |
| --- | --- |
| GraphQL requests, per API key, or per user and tenant | 600 GraphQL requests a minute |
| Synchronous validate and translate, per key or user | 60 calls a minute |

Your platform operator can set other limits for a deployment. A request over the limit is refused
with the code `RATE_LIMITED`:

- the GraphQL API answers HTTP `429` with a GraphQL error whose `extensions.code` is `RATE_LIMITED`
  and whose `extensions.retryAfterSeconds` says how many seconds remain until the next window
  (1 to 60), and the same number in the `Retry-After` header;
- the synchronous API answers `429` with `{"code":"RATE_LIMITED", ..., "retryAfterSeconds": n}` and
  `Retry-After`.

Wait that long and send the request again. Spreading a batch over the minute avoids the limit.

## The API enforces every check

The API checks every request: the role of the membership, the partner scope, the tenant, and the
MFA requirement. The console hides or disables what your role cannot do, but that is only a
convenience. Someone who calls the API directly with a lower role gets `FORBIDDEN`, whatever the
console shows. Changes to roles, scopes and keys apply from the next request.

## Known limits

- Pending invitations outlive the Admin who sent them; revoke them yourself when you remove or
  demote an Admin (see [remove a member](#remove-a-member)).
- Operators set up the platform's own sign-in, outside this guide.
