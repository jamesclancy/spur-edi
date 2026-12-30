# WP-838: P8 security review, G7 checklist and gate report
Phase: P8 · Packages: docs/security (P8 review), docs/runbooks (G7 verification), specs/gates (G7 report template), tools (small check scripts only if a G7 item needs one) · Depends on: WP-801, WP-802, WP-803, WP-804, WP-805, WP-806, WP-807, WP-808, WP-809, WP-810, WP-810b, WP-811, WP-812, WP-813, WP-814, WP-815, WP-816, WP-817, WP-818, WP-819, WP-820, WP-821, WP-822, WP-823, WP-824, WP-825, WP-826, WP-827, WP-828, WP-829, WP-830, WP-831, WP-832, WP-833, WP-834, WP-835, WP-836, WP-837, WP-837b, WP-839, WP-840, WP-841, WP-842, WP-843
Requirements: section 17 Gate G7 (items 1 to 7); REQ-SEC-001, REQ-SEC-012, REQ-SEC-014 to REQ-SEC-018; REQ-MCP-001 to REQ-MCP-010; WP-608c as the pattern

## Goal
The P8 surface has a written security review with findings fixed or tracked, a G7 verification runbook
that a person follows on staging, and a gate report template with one line per G7 item and the evidence
each needs. The spec owner closes G7 from it.

## Inputs
Section 17 Gate G7; `docs/security/v1-review.md` and WP-608c as the pattern; every P8 work package's
tests; holdout set E results (run by the integrator, outside the repository).

## Deliverables
1. `docs/security/p8-review.md`: threat model and review of the new entry points (sync endpoints,
   hosted MCP, webhook delivery, invitation links, sign-in discovery), the new trust boundaries (tenant
   identity providers, scoped memberships, assistant tool calls, MCP payload access), and the data flows that may carry
   payload content only under REQ-MCP-010 or never. Findings with severity; high and critical fixed in this PR or by follow-up work
   packages before G7.
2. `docs/runbooks/g7-verification.md`: the staging steps for G7 items 1, 4 (hosted), 6 and 7, including
   the synchronous translate p95 measurement method, and a check that an auth-stack deploy keeps
   tenant providers on the console client (WP-810b, Q-1067c).
3. `specs/gates/G7-report.md` as a template listing each G7 item, the test names or runbook steps that
   prove it, and empty result fields.
4. A CI check that the cross-tenant and cross-scope suites and the MCP manifest contract test ran and
   passed on the release commit, if not already reported by CI.

## Acceptance criteria
- [ ] AC1 Every G7 item maps to named tests or runbook steps in the report template (section 17).
- [ ] AC2 The review covers each new entry point and trust boundary listed above, with at least the
  checks of G7 items 2 to 4.
- [ ] AC3 No finding of high or critical severity is open at merge; medium findings have a follow-up
  entry in the P8 backlog file.
- [ ] AC4 The runbook's p95 method states sample size, document, environment and how the number is
  computed.

## Test plan
Documentation review; any check script has unit tests.

## Out of scope
Running set E and signing off G7 (the integrator and the spec owner).

## Frozen contracts
None.

## Size
About 600 to 900 changed lines, mostly documentation.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
