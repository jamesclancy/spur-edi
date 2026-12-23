# WP-317: Partner acknowledgement settings (CR-032)
Phase: P3 · Packages: packages/domain, packages/db (including the frozen `packages/db/schema`, exactly as CR-032 approves), packages/config-compiler, packages/graphql, packages/engine (deliver), apps/api, apps/web · Depends on: WP-307, WP-502
Requirements: REQ-ACK-002, REQ-ACK-004, REQ-DB-004, REQ-DB-007, REQ-ARC-006, REQ-API-004; section 7 `partner`; CR-032, Q-020, Q-263

## Goal
A separate partner setting says that the partner acknowledges our files. It is off by default, and only then does an outbound file expect an acknowledgement. A partner's deadline may be empty and falls back to the tenant default, then to 24 hours.

## Inputs
- **CR-032 (approved 2026-12-23) is the specification**: "Proposed changes" 1 to 6, "Compatibility" and "Tests". It is the approval to edit `packages/db/schema/index.ts` for `partner.ack_sla_minutes` and its check, and nothing else there. `packages/ports` and `apps/api/schema.graphql` do not change.
- WP-307 `packages/engine/src/deliver/ack.ts` and `EngineDeps.tenantAckSlaMinutes`.
- WP-502's Postgres partner repository and `upsertPartner`. It was built on the `NOT NULL` column, so this package changes it.

## Deliverables
- `partner.attributes.acknowledgesOurFiles`, optional, with titles and descriptions for the console form.
- The nullable column, its check and the migration, with the next free number.
- The fallback in the config compiler; the snapshot always holds a number.
- Null clears a deadline and leaving it out keeps it, in the resolver, the repository and the console; the console's help text and "Default" in the list.
- Bundle import accepts null, and reads 0 or less as null. The seed partners use null.
- The engine rule of CR-032 change 6; `tenantAckSlaMinutes`, the "0 is unset" rule and the `SPEC-Q-263` markers removed.
- `specs/questions/Q-263.md` set to answered: CR-032.
- `specs/questions/Q-268.md` point 1 set to answered by CR-032, and WP-502's marker for it removed.

## Acceptance criteria
- [ ] AC1 By default, and with only `acknowledgement: always`, an outbound file expects no acknowledgement. With the setting on, X12 and EDIFACT files expect one; a CSV file, a 997, a 999, a TA1 and a CONTRL do not (REQ-ACK-002, REQ-ACK-004).
- [ ] AC2 The partner's number wins; without one the tenant default is used, then 1440. Another tenant's default is never used, and a changed default changes the snapshot checksum (REQ-ACK-004, REQ-ARC-006).
- [ ] AC3 The migration, run as the owner with forced RLS on rows of 1440, 60, 0 and -5 in two tenants, gives 1440, 60, null and null, and RLS is forced again afterwards. Inserting 0 fails (REQ-DB-004, REQ-DB-007).
- [ ] AC4 `upsertPartner` with null clears the deadline, without the field keeps it, and with 0 or a negative number returns a `UserError` (REQ-API-004).
- [ ] AC5 A bundle keeps the setting and an empty deadline through export and import. A bundle from before the change imports, and the preview shows that it turns the setting off.
- [ ] AC6 In the console, emptying the deadline clears it, the checkbox saves and reloads, and the list shows "Default".

## Test plan
- Unit tests in each package; the migration and repository tests on Postgres (Testcontainers); a console test for AC6.

## Out of scope
- Matching acknowledgements and the overdue sweep (WP-308b). Acknowledgements we send (WP-308). A mutation for tenant settings.

## Size
About 600 lines with tests, not counting the generated Drizzle snapshot.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
