# WP-909: Starter kit: sample partners, channels and routes as an importable config bundle
Phase: P9 · Packages: packages/starter-kit (new: kit sources, sample files, expected outputs, bundle build, tests), docs/guide (starter-kit.md) · Depends on: WP-901, WP-310, WP-522, WP-522c, WP-537, WP-538, WP-607, WP-719, WP-827, WP-828, WP-909a
Requirements: REQ-PRT-010, REQ-ENV-005, REQ-CH-001, REQ-CH-004, REQ-SCR-011, REQ-SEC-003; section 16 "Operations"; ADR-012; Q-1095; Q-1125; P9 backlog entry 1 ("sample configurations beyond the one demo route, as a starter kit that a new tenant or self-hoster can import")

## Goal
A new tenant or self-hoster imports one config bundle with the existing preview and apply flow and
gets a small, working set of invented partners, channels, routes, translation rules, grammars,
mappings with test cases and code lists. Dropping the kit's sample files on the local stack produces
the expected outputs. The guide page explains what is inside and the order things are set up in.

## Inputs
The bundle archive format and writer (`packages/domain/src/config/bundle-archive.ts`); bundle import
checks (WP-522, WP-538, WP-719); the local runner (WP-310); the invented sample grammars
(`packages/grammar-packs/samples`: CSV, JSON, XML, fixed and the invented X12 `ZZ_DEMO_ORDER`); the
development seed's codes (`DEMO_CODES`), which the kit must not collide with; Q-1125 (decision).

## Deliverables
1. `packages/starter-kit`: a private MIT workspace package. Kit sources as one readable file per entity
   type, in the bundle's canonical JSON, with codes prefixed `KIT-`; sample input files; expected
   outputs.
2. Content: three invented partners with identifiers, one partner group, envelope profiles for the
   invented X12 sample, `localdir` channels for the local stack, and routes that each teach one thing:
   CSV to JSON, JSON to XML, fixed-width to CSV, a passthrough route, and an X12 route around the
   invented transaction set. Translation rules show specificity: one partner rule and one group rule
   for the same message type (REQ-PRT-010). Mappings carry test cases (REQ-SCR-011). One invented code
   list. No EDIFACT grammar, code list or code values and no ASC X12 transaction set (Q-1125, ADR-012,
   Q-1095).
3. A build script writing `dist/spur-starter-kit.zip` with the domain's bundle writer: scope
   `selected`, a fixed bundle id (UUIDv5 of a kit name and version) and a fixed `exportedAt`, so the
   build is deterministic. No secret and no secret placeholder value is in the kit (REQ-SEC-003).
4. An integration test on the local stack's Postgres: preview the kit into an empty tenant (only
   creates, no ambiguity), apply it, then run each sample file through the local runner and compare the
   delivered files with the expected outputs. A second test previews into a tenant with the dev seed
   loaded: no deletes, no changes to seed items.
5. `docs/guide/starter-kit.md`: what each item teaches, how to build or download the bundle, import
   through the Config bundles screen or `spur config push`, what to change afterwards (folder paths,
   real hosts, secrets set by an Admin), and the order to read the items in (partners, channels,
   grammars, mappings, rules, routes).

## Acceptance criteria
- [ ] AC1 Into an empty tenant, the preview lists only creates and no `AMBIGUOUS_TRANSLATION`; apply
  succeeds (integration test; REQ-PRT-010).
- [ ] AC2 Each sample file, dropped into its `localdir` inbound folder on the local stack, produces its
  expected output in the outbound folder (integration test).
- [ ] AC3 Into a tenant holding the dev seed, the preview has no deletes and changes no seed item
  (scope `selected`; integration test).
- [ ] AC4 Two builds produce byte-identical zips; the archive passes `readBundleArchive` (unit test).
- [ ] AC5 Every mapping's test cases pass with the test bench library (REQ-SCR-011).
- [ ] AC6 No kit file holds an EDIFACT grammar, code list or code value, an ASC X12 transaction set
  other than the invented sample, a secret, or a real company name or host (test scan for secret keys
  and host names, plus reviewer check; ADR-012, Q-1095, Q-1125).
- [ ] AC7 The guide page builds and passes the link check.

## Test plan
Unit tests for the build; integration tests with Testcontainers Postgres and the local runner.

## Out of scope
A new import path or console screen (the existing preview and apply flow is the import); automatic
import into new tenants; channels that need secrets to run.

## Frozen contracts
None. `packages/db/schema` is not touched.

## Size
About 1,200 to 1,500 changed lines, kit data and expected outputs included.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
