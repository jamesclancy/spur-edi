# Q-1163: Which kinds of organisation the landing page names, and what "get started" offers

- Raised by: Planner (P10), 2026-12-31
- Spec: REQ-WEB-019 (new, P10); section 2; section 15 role matrix; Q-1092; WP-904, WP-909;
  spec owner's P10 request of 2026-12-31 ("who can use it: the kinds of organisation and the roles
  in them")
- Status: answered

## Question

The spec owner asked the page to say who can use Spur: the kinds of organisation and the roles in
them. The roles are fixed by section 15 (Admin, Developer, Operator, Viewer). The kinds of
organisation are not listed anywhere. Which should the page name? And since Spur has no hosted
offering, no sign-up and no release (Q-1092), what may "get started" offer?

## Facts

- Section 2 describes the product's capabilities, not its customers. The P9 backlog names personas:
  integration developers, self-hosters, onboarding specialists, tenant admins, platform operators.
- The digital twins of section 17 are invented retailers, a large buyer and a flat-file supplier.
- Spur runs on a laptop with Docker and is designed to deploy into the operator's own AWS account
  (ADR-008, ADR-009); G6-full on AWS is deferred (CR-131), and nothing is released (Q-1092).

## Options

- **(a) Name four kinds of organisation, each with one sentence the code backs:** retailers and
  buyers exchanging orders, invoices and despatch advices with many suppliers; suppliers and
  manufacturers answering their customers' EDI and their own ERP's CSV or JSON; logistics and
  fulfilment providers moving files over SFTP, AS2 and HTTP; and integrators or software teams who
  run Spur for others as separate tenants. "Get started" offers only links into the guide: the
  first route in 15 minutes, the starter kit and the guide home. No sign-up, contact form, pricing,
  hosted trial or download claim.
- **(b) Describe personas only (integration developer, operator, admin), not organisations.**
- **(c) Let the content work package choose.**

## Reading taken

Option (a). WP-1003 writes to it. Any other kind of organisation, or any call to action beyond the
three guide links, waits for the spec owner.

## Decision needed

Before WP-1003 is built.

## Decision

Decided by the spec owner on 2026-12-31.

Accepted option (a), the reading taken, as written.

- **Kinds of organisation**, four in all:
  - retailers and buyers;
  - suppliers and manufacturers;
  - logistics and fulfilment providers;
  - integrators or software teams who run Spur for others.
- **Roles**: a role table of Admin, Developer, Operator and Viewer, tested against the console's role
  rules.
- **Get started**: only three links into the guide (the first route in 15 minutes, the starter kit,
  the guide home). No sign-up, contact form, pricing, hosted trial or download claim (WP-1003).
