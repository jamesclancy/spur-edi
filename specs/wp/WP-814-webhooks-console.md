# WP-814: Event webhooks in the console
Phase: P8 · Packages: apps/web (`/admin/webhooks` screen) · Depends on: WP-813, WP-512
Requirements: REQ-API-016, REQ-SEC-017, REQ-WEB-004, REQ-WEB-007; section 14 screens (Webhooks); CR-092

## Goal
Admins manage webhook subscriptions: create, edit filters, deactivate, delete, set the URL (write-only),
rotate the signing secret (shown once with a copy button), send a test event, and read the delivery
log.

## Inputs
WP-811 and WP-813 operations; the alert rules screen (WP-712) as the pattern.

## Deliverables
1. List and edit screens, with partner and message type pickers.
2. Secret dialog shown once after rotation, cleared from memory on close.
3. Delivery log table with paging and outcome filter.
4. A short "verify a signature" help panel written from Q-962.

## Acceptance criteria
- [ ] AC1 An admin creates a subscription, sets its URL (never shown again), rotates the secret and sees
  it once; reopening the screen does not show it.
- [ ] AC2 Non-admins do not see the Webhooks entry, and the route shows the not-allowed page
  (REQ-WEB-004).
- [ ] AC3 "Send test event" adds a delivery log row after the next poll.
- [ ] AC4 Playwright journey against the local stack and the HTTP twin; axe finds no serious issue
  (REQ-WEB-007).

## Test plan
Component tests; one Playwright journey.

## Out of scope
API and delivery behaviour.

## Frozen contracts
None.

## Size
About 700 to 900 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
