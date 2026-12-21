# WP-408: Partner simulator personas and load generator
Phase: P4 · Packages: tools/partner-simulator (new), tools/load-generator (new), docker/compose.yaml (partner-simulator service only), docker/README.md, root package.json (scripts only) · Depends on: WP-402, WP-403, WP-404, WP-405, WP-406, WP-407, WP-002
Requirements: section 17 "Digital twins" (personas), section 1 rule 5 (digital twins), section 17 holdout set B and Gate G4, NFR-02 (load generator, local burst only), REQ-CH-002, REQ-CH-003, REQ-ENV-004 (Chaos Partner inputs)

## Goal
`tools/partner-simulator` runs the four section 17 personas over the local channel twins, so complete partner flows run offline: RetailCo, BigBox, FlatFile Inc and Chaos Partner. Each persona sends its documents through its channel and checks what comes back. The simulator joins the `pnpm dev` compose stack (Q-013). `tools/load-generator` drives synthetic partners and files at a target rate through the same twins. Together with the local runner (WP-310), this is what the integrator uses for holdout set B at Gate G4.

## Inputs
- Section 17 (digital twins and personas, holdout scenarios set B, G4 pass condition); section 11 channel table and local twins; section 4 local topology (`partner-simulator` in compose); section 16 NFR-02.
- WP-402 to WP-407: channel adapters and their twins; WP-405 `local-server.ts` for http-in; WP-407 local AS2 stub.
- WP-002 compose file and `tools/stack-health` (the new service must pass its health and pinning rules).
- Q-013 (the partner simulator joins compose here).
- Clean room (section 1): every sample document is authored in this repo from public standards (UNECE D96A directory for EDIFACT, the persona descriptions for X12); none is copied from another translator or its examples.
- Dependency note: section 18 lists WP-402 to WP-406. BigBox sends through the AS2 stub, so this package also depends on WP-407.

## Deliverables
- `tools/partner-simulator/`: a Node CLI and long-running service (`spur-sim`), MIT, ESM.
  - Persona definitions as validated config (Zod): identifiers, channel endpoints, message types sent and expected back, timing.
  - RetailCo: uploads EDIFACT ORDERS D96A interchanges to the SFTP twin; watches its SFTP return folder for INVOIC and CONTRL and checks each by envelope sniff (UNB/UNH message type, interchange reference) only.
  - BigBox: drops X12 850 interchanges into the AS2 stub inbox; watches the stub outbox for 855, 856, 810 and 997 and checks each by ST01 and control numbers.
  - FlatFile Inc: posts CSV orders to http-in (through the WP-405 handler on the local API or runner); runs a webhook receiver (`node:http`) that accepts JSON confirmations from `http-out` and checks them against the orders sent.
  - Chaos Partner: wrong separators, duplicate files (same name and content), reused control numbers, late acknowledgements and rejecting acknowledgements back to Spur, and slow and flaky SFTP through an in-house TCP fault proxy (latency, bandwidth cap, dropped connections) in front of the SFTP twin.
  - A results report per run: per persona, documents sent, responses expected and received, mismatches by name and symptom, timings. Exit code non-zero on any mismatch.
  - Sample documents in `tools/partner-simulator/fixtures/` generated from templates with deterministic content per seed.
- `docker/compose.yaml`: a `partner-simulator` service built from `tools/partner-simulator`, with a pinned base image, a health check, documented ports, depending on the twin services (Q-013); `tools/stack-health` rules pass for it.
- `tools/load-generator/`: a CLI that creates N synthetic partners and sends files at a target rate (files per second, burst and steady modes) through chosen channel twins (SFTP, http-in, S3 or folder), deterministic per seed, reporting files sent, achieved rate, errors and latency percentiles of the send side.
- Root scripts: `pnpm sim` (run personas once against the running stack) and `pnpm load` (load generator), documented in `docker/README.md`.

## Acceptance criteria
- [ ] AC1 Each of the four personas in section 17 exists as a config and can be run alone with `pnpm sim --persona <name>` ("Personas of section 17").
- [ ] AC2 RetailCo uploads an ORDERS D96A interchange to the SFTP twin, and its checker accepts an INVOIC and a CONTRL placed in its return folder and reports a missing one as a mismatch.
- [ ] AC3 BigBox drops an X12 850 into the AS2 stub inbox, and its checker accepts 855, 856, 810 and 997 placed in the stub outbox and reports a wrong control number as a mismatch.
- [ ] AC4 FlatFile Inc posts a CSV order to an http-in handler served by `local-server.ts` and receives `202` with an artifact id; its webhook accepts a matching JSON confirmation and reports an unmatched one.
- [ ] AC5 Chaos Partner produces each listed fault: a file with non-default separators, a duplicate file, a reused interchange control number, a late acknowledgement after a configured delay, a rejecting acknowledgement, and SFTP sessions through the fault proxy with added latency and a dropped connection mid-transfer (REQ-CH-002, REQ-CH-003, REQ-ENV-004 inputs).
- [ ] AC6 Every generated sample validates against the shape its persona declares (EDIFACT service segments and counts, X12 ISA/GS/ST and trailer counts, CSV header), and two runs with the same seed produce byte-identical files.
- [ ] AC7 `docker compose up` starts `partner-simulator` healthy with the rest of the stack, and `pnpm stack:health` passes with its image pinned (Q-013, section 5 pinned tags).
- [ ] AC8 The load generator sends at a configured rate (for example 50 files per second for 60 seconds to the folder twin) within 10% of target and reports achieved rate and send-side p50, p95 and p99 latency; two runs with one seed send the same file set (NFR-02, local).
- [ ] AC9 The simulator report names failures by persona, scenario and symptom only, never by payload content, in line with the holdout reporting rule (section 17).

## Test plan
- Unit tests for persona config validation, document generators (structure checks and seed determinism), response checkers (accept and mismatch cases) and the fault proxy.
- Integration tests (integration tag) against the twins via Testcontainers or the compose stack: RetailCo over SFTP, BigBox over the AS2 stub folder, FlatFile through `local-server.ts`, Chaos faults through the proxy.
- A smoke test of the load generator against the folder twin at a low rate.
- Full persona flows through the engine are not tests of this package: they need WP-310 and run as holdout set B at Gate G4 (integrator).

## Out of scope
- Holdout scenarios themselves (kept in `spur-holdout`, integrator only) and `tools/holdout-runner`.
- The engine, mappings and outbound documents Spur produces (P1 to P3); this package only checks what arrives.
- Staging load and chaos tests with k6 (WP-608).
- Any change to channel adapters; a defect found in one is reported against its work package.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
