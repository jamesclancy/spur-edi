# Sign-in

This page is for tenant Admins. It explains how people sign in to your tenant: through the
platform's own sign-in, or through your organisation's own SAML or OIDC identity provider, and how
to require multi-factor sign-in (MFA). Who may do what once signed in is on the
[access management](access.md) page.

The settings are on **Admin > Sign-in** and **Admin > Users**, which only Admins open. The examples
use the invented tenant `acme` and its domain `acme.example.com`; every TXT value and secret is
visibly fake.

## How people sign in

**Sign in to Spur** asks for the person's **Work email**, then **Continue**:

- If the email's domain is verified for a tenant whose provider is turned on, the person is sent to
  that provider.
- Otherwise they go to the platform sign-in.

The page lists no domains, and its answer looks the same either way, so it does not reveal which
domains have their own provider.

Signing in does not make anyone a member. A person reaches a tenant only through a membership, from
an invitation or an Admin adding them (see [invite people by email](access.md#invite-people-by-email)).

## Your own identity provider

An Admin can connect one SAML or OIDC provider for the tenant, so your staff sign in with the
accounts your organisation already manages. It takes three steps on **Admin > Sign-in**: connect
the provider, claim your email domains, and turn the provider on.

### Connect the provider

Under **Identity provider**, choose the **Type**:

| Type | What you enter |
| --- | --- |
| SAML | The **Metadata URL** of your provider |
| OIDC | The **Issuer URL**, the **Client ID** and the **Client secret** |

The URL must be an https address, for example `https://login.acme.example.com/metadata.xml`, with no
user name or password in it. The client secret goes to the identity service only; Spur never stores
it, shows it or writes it to the audit log. **Save provider** sets the provider up, turned off; the
identity service reads your metadata or issuer document first and may answer "The identity
provider service refused this provider". Saving again replaces the provider and leaves it on or
off as it was. The reply address to register at your provider comes from your platform
operator.

### Claim an email domain

Under **Email domains**, enter a **Domain** and choose **Add domain**. The table then shows the TXT
record that proves you control the domain: its **TXT record name** is the domain with
`_spur-verify.` in front, and its **TXT record value** starts with `spur-verify=`.

```text
TXT record name:  _spur-verify.acme.example.com
TXT record value: spur-verify=EXAMPLE-not-a-real-verification-token-00000
```

Publish the record in your DNS, wait until it is visible, then choose **Verify**. Spur looks the
record up and marks the domain **Verified** only when the value matches. If it is not found yet,
you see "The TXT record was not found with the expected value"; try again later.

- One tenant at a time can hold a domain. A domain verified by another tenant cannot be verified
  here.
- A tenant can claim at most 20 domains.
- You need a provider before you can claim a domain.

### Turn the provider on

**Turn on** starts sending people from your verified domains to your provider when they sign in;
**Turn off** stops it, and they use the platform sign-in again. Sign-in offers your provider only
for a verified domain and only while the provider is on.

### What its users can reach

Someone who signs in through your provider can use their membership of this tenant only. Even if
the same person is a member of other tenants, a sign-in through your provider does not reach them;
they sign in another way for those. They cannot accept another tenant's invitation through your
provider either.

They still need a membership. Invite them by email on **Admin > Users**; once they have signed in
through your provider, an invitation to their address adds them at once.

Every provider change (set up, turn on or off, remove, domain claim and verification) is audited,
never with a secret. Removing the provider through the API (`removeTenantIdentityProvider`) takes it
off the identity service and ends sign-in through it.

Platform operators keep tenant providers working after a platform deploy; their side is in the
runbook `docs/runbooks/identity-provider-reconcile.md`, not in this guide.

## Require multi-factor sign-in

On **Admin > Users**, tick **Require multi-factor sign-in for every user of this tenant** and choose
**Save**. To turn it on you must have signed in with multi-factor authentication yourself;
otherwise the API refuses with "Sign in with multi-factor authentication before requiring it for
the tenant", so you cannot lock yourself out. The change is audited with the setting before and
after.

While it is on:

- A user whose sign-in did not use MFA sees the page **Multi-factor sign-in required** instead of
  the tenant, with no tenant data. It asks them to turn on multi-factor authentication (an
  authenticator app), sign out and sign in again.
- The API refuses every request of such a user for this tenant with `FORBIDDEN` and
  `extensions.reason` `MFA_REQUIRED`.
- The same person can still use other tenants that do not require MFA.
- API keys are not affected: scripts keep working.

Sign-ins through a tenant's own identity provider do not count as multi-factor sign-in yet, even
if your provider asked for a second factor. If you require MFA, users who sign in through your
provider are refused until that changes or you turn the requirement off. **Admin > Sign-in** warns
about this while the requirement is on.

## The API enforces every check

The API checks every request: the membership and its role, the tenant a provider's user is bound
to, and the MFA requirement. The console only shows what the API will allow, and hiding a control
there is only a convenience; the API refuses a request it does not allow, whoever sends it.

## Known limits

- A verified domain is not checked again later: the claim stays with your tenant even if the
  domain later lapses or changes hands.
- After you turn the provider off or lose a domain, your users' stored email addresses are
  refreshed at their next sign-in or by the daily refresh, not at once.
