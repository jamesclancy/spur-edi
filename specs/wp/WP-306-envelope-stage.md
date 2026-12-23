# WP-306: Envelope stage for merge `none`: outbound legs, serialization, control numbers
Phase: P3 · Packages: packages/engine (envelope) · Depends on: WP-305, WP-108, WP-109, WP-116, WP-118
Requirements: REQ-ENG-040..047, REQ-ENV-001, REQ-ENV-002, REQ-ENV-003, REQ-ENV-005, REQ-BLOB-001, REQ-BLOB-002, REQ-CNT-001; section 8 stage 4 "Envelope"; section 7 object layout `out/`; Q-027, Q-172, Q-173, Q-199

## Goal
The last step of the process job turns each translated outbound document into an outbound file when its leg's merge policy is `none`. It picks the route's outbound leg whose filters match (partner or partner group, editype, message type, test flag; first match by `seq`), serializes the tree with its grammar, and for EDI wraps it in an interchange using the envelope profile that applies (tenant default, then editype default, then partner override, REQ-ENV-005). Control numbers come from counters keyed `ctl:<standard>:<level>:<partnerId>` (REQ-ENV-003), allocated idempotently per artifact so a re-run reuses them. The bytes are written once under `out/`, an outbound `file` artifact reaches stage `enveloped` with its control reference, and a deliver job is sent. No matching leg gives `NO_OUTBOUND_LEG`; a tree that the writer rejects gives `SERIALIZE_INVALID`.

This package is on the end-to-end path. Merge policies `per-run` and `window` and the flush job are WP-306b.

## Inputs
- Section 8 stage 4; section 12 REQ-ENV-001 to 005; section 7 `route_outbound`, counters, object layout; REQ-CNT-001.
- `@spur/domain` envelope settings (`x12EnvelopeSettingsSchema`, `edifactEnvelopeSettingsSchema`, `resolveEnvelopeSettings`), `MergePolicy`; `CompiledOutboundLeg`, `CompiledEnvelopeProfile`, `CompiledPartner`, `CompiledPartnerGroup`.
- `@spur/edi-core` `serializeDocument`, `writeEdifactInterchange` (UNA rules, groups, Q-172 repetition separator, Q-173 optional elements), the X12 writer (WP-118 field rules); the WP-116 envelope settings.
- `TrackingStore.allocateCounter` (idempotent per owner `artifactId` and `callIndex`), `SecretStore` (Q-199: S005 and UNG 0058 passwords are resolved from references and passed outside `settings`; never logged).
- Q-027: `testIndicator` is `'T'`, `'P'` or null, compiled to a boolean filter.
- WP-305 translated documents and their tree records.

## Deliverables
- `src/envelope/`:
  - `selectOutboundLeg(route, doc, config)`: first leg by `seq` whose non-null filters all match (`toPartnerId` equals the receiver, or `toGroupId` contains it; editype; message type; test indicator against the document's test flag);
  - serialization with the target grammar; EDI wrapping per REQ-ENV-001 (ISA01 to ISA04, qualifiers and ids, repetition separator, version, ISA14, ISA15 from the test flag, GS01 from the transaction set as the profile maps it, GS02/03, GS08) and REQ-ENV-002 (UNA emission, syntax identifier, sender and recipient, application reference, test indicator, optional UNG groups);
  - control numbers: ISA13 nine digits, GS06, ST02, UNB 0020, UNH 0062 from `allocateCounter` with call indexes fixed per level and document, with the profile's wrap-around limit;
  - one outbound file per document for merge `none`, written once under `t/<tenantId>/out/<yyyy>/<mm>/<dd>/<fileArtifactId>`; the outbound `file` artifact (direction `out`, stage `enveloped`, channel id of the leg, partners, control reference, test flag, parent the outbound document);
  - deliver jobs batched with WP-301's `sendJobs`;
  - errors `NO_OUTBOUND_LEG`, `SERIALIZE_INVALID`, `CONFIG_INVALID` (incomplete profile).
- Registration in the process job after translate (and after parse for passthrough, used by WP-303b). Documents whose leg merges are left at stage `translated` for WP-306b.

## Acceptance criteria
- [ ] AC1 A translated JSON document with a matching `localdir` leg and merge `none` produces one outbound file under `out/`, a file artifact at stage `enveloped`, and one deliver job (section 18 minimum "`none` correct", REQ-ENG-040..047).
- [ ] AC2 Leg selection: with three legs, the first by `seq` whose filters match wins; a partner-group filter matches a member; a test-flag filter of `'T'` skips a production document; no match gives `NO_OUTBOUND_LEG` (section 8 stage 4, Q-027).
- [ ] AC3 An X12 output gets ISA, GS, ST, SE, GE, IEA with ISA13, GS06 and ST02 from counters, ISA15 `T` for a test document, and the counts right; the bytes parse back with the X12 codec (REQ-ENV-001, REQ-ENV-003).
- [ ] AC4 An EDIFACT output gets UNA per the profile's rule, UNB with the syntax identifier and parties, UNH reference from counters and UNZ count; with groups enabled, consecutive messages of one type share one UNG..UNE (REQ-ENV-002).
- [ ] AC5 Profile inheritance: a partner override beats the editype default, which beats the tenant default (REQ-ENV-005).
- [ ] AC6 Re-running the envelope step after a crash reuses the same control numbers and writes no second object (REQ-ENV-003, REQ-BLOB-001, REQ-ENG-004).
- [ ] AC7 100 concurrent envelope steps for one partner get 100 distinct, gap-free ISA13 values (REQ-CNT-001, REQ-ENV-003).
- [ ] AC8 An S005 password reference is resolved through the SecretStore and written in UNB, and never appears in logs or events (Q-199).
- [ ] AC9 A tree the writer rejects gives `SERIALIZE_INVALID` with the writer's issues.

## Test plan
- Unit tests in `packages/engine/test/envelope/` with the memory adapter set, envelope profile fixtures and the sample grammars; a concurrency test with parallel jobs on the memory tracking store for AC7.

## Out of scope
- `per-run` and `window` merge policies, merge batches and the flush job (WP-306b).
- Envelope field override hooks (REQ-SCR-012): CR-030 (`defineHook`, Q-232, Q-255) is proposed. A hook work package follows once it is approved, after the end-to-end path works.
- Acknowledgement documents (WP-308). Delivery (WP-307).

## Size
About 1,400 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
