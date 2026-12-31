# Q-1160: Where the P10 landing page is served, and how visitors reach it

- Raised by: Planner (P10), 2026-12-31
- Spec: REQ-WEB-018 (new, P10); REQ-WEB-002 (route protection in `proxy.ts`); REQ-WEB-003; Q-1123;
  WP-910 (the guide served under `/docs`); spec owner's P10 request of 2026-12-31
- Status: answered

## Question

The spec owner asked for a public landing page, served without sign-in alongside `/docs`. The
console's `/` is taken: it needs a session and sends a user to their tenant or lists their tenants
(REQ-WEB-003). Which path should the landing page use, and should anything link to it?

## Facts

- `apps/web/src/app/page.tsx` serves `/` as the tenant chooser; `proxy.ts` sends a signed-out
  visitor to sign-in.
- WP-910 serves the built guide under `/docs` without sign-in, with the console's security headers.
- No public website for Spur exists, and Q-1123 kept the guide inside the console so it works in
  every deployment, offline included.

## Options

- **(a) A new public path, `/welcome`, served like `/docs`.** `/` and sign-in behave as today. The
  sign-in page and the guide home each get one link to it. Smallest change; nothing a signed-in
  user does changes.
- **(b) Signed-out visitors to `/` see the landing page instead of being sent to sign-in.** It is
  more discoverable, but it changes `proxy.ts` behaviour that every journey and the holdout console
  journeys rely on.
- **(c) Under the guide, at `/docs/welcome`.** No new public path, but the page then sits inside
  the guide's navigation and layout.

## Reading taken

Option (a): `/welcome`, static, signed out, no tenant data, same security headers as `/docs`; one
link from the sign-in page and one from the guide home. `/` and the sign-in flow are unchanged.
WP-1001 and WP-1004 are written to this reading and mark the path `// SPEC-Q-1160`.

## Decision needed

Before WP-1004 is built. WP-1001 to WP-1003 need only the relative link convention.

## Decision

Decided by the spec owner on 2026-12-31.

Accepted option (a), the reading taken: the landing page is served at `/welcome`, static, signed out,
with no tenant data and the same security headers as `/docs`. The sign-in page and the guide home each
link to it once. `/` and the sign-in flow are unchanged (WP-1001, WP-1004).
