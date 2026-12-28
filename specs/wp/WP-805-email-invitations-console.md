# WP-805: Email invitations in the console
Phase: P8 · Packages: apps/web (users screen, `/invite/[token]` page, sign-in return path) · Depends on: WP-804, WP-512, WP-535
Requirements: REQ-WEB-014, REQ-SEC-014, REQ-WEB-002, REQ-WEB-004, REQ-WEB-007; section 14 screens (Invitation); CR-089; Q-965

## Goal
Admins invite by email from Users and keys, see pending invitations with their expiry, and resend or
revoke them. A person who opens an invitation link signs in (or signs up) and accepts it, landing in
the tenant.

## Inputs
WP-804's operations; `users-screen.tsx`; the sign-in route handlers and their return-path handling
(WP-535).

## Deliverables
1. Users screen: invite form (email, role), pending invitations table, resend and revoke actions; the
   Q-072 hint text about "people who have signed in once" removed.
2. `/invite/[token]` outside tenant scope: if signed out, starts sign-in with a safe return path to the
   same page; if signed in, shows `invitationPreview` and an Accept button; after accepting, redirects to
   `/t/<slug>`.
3. Messages for the NOT_FOUND case that do not say which condition failed.

## Acceptance criteria
- [ ] AC1 An admin invites an email and sees it in the pending list with its expiry; resend and revoke
  update the list (REQ-WEB-014).
- [ ] AC2 Non-admins do not see the invite form or the pending list (REQ-WEB-004).
- [ ] AC3 A signed-out visit to `/invite/<token>` returns to the same page after sign-in; the return
  path accepts only same-origin relative paths (open-redirect test).
- [ ] AC4 Accepting lands the user in the tenant; an invalid token shows one generic message.
- [ ] AC5 The token is never written to logs, analytics, the page title or a third-party request; the
  page sends `Referrer-Policy: no-referrer`.
- [ ] AC6 Playwright journey on the local stack: invite, read the email in Mailpit, sign in as the
  invited user, accept, see the tenant; axe finds no serious issue (REQ-WEB-007).

## Test plan
Component tests; one Playwright journey tagged for the stack.

## Out of scope
Scope selection in the invite form (WP-808).

## Frozen contracts
None.

## Size
About 700 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
