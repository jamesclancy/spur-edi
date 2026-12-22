# WP-113: Codec benchmark and envelope-scan fast path
Phase: P1 · Packages: packages/edi-core, tools/codec-bench · Depends on: WP-104, WP-105, WP-106, WP-107, WP-108, WP-109, WP-117
Requirements: REQ-GRM-005, REQ-GRM-014, REQ-ENG-008; NFR-06 (50 MB file cap); decision D-01 (ADR-001)

## Goal
EDIFACT and X12 codecs gain an envelope scan: a tokenizer pass that finds every document's byte range and count without building trees, so the engine can split large files into chunk jobs (REQ-ENG-008). A benchmark measures every codec for MB per second, peak memory and documents per second on 5 KB ORDERS messages, and writes a report that Gate G1 uses to settle D-01 (REQ-GRM-014). Per Q-032, the G1 numbers come from an arm64 machine or CI runner with the process capped at 1,024 MB, as a proxy for the 1,024 MB arm64 Lambda; the real Lambda run is confirmed at Gate G6. The peak memory budget of REQ-GRM-005 is asserted.

## Inputs
- REQ-GRM-005 (peak memory under four times file size for EDIFACT, X12, CSV and fixed), REQ-GRM-014 (benchmark on a 1,024 MB arm64 Lambda), REQ-ENG-008, NFR-06; ADR-001 (D-01 revisit at G1).
- WP-102 `EditypeCodec` (optional scan method); WP-104 to WP-109 codecs.
- Q-032 (decided): no AWS deployment exists before P6. G1 accepts numbers from an arm64 machine or CI runner with the process capped at 1,024 MB as a proxy for the 1,024 MB arm64 Lambda; the report names the machine; this work package still ships a Lambda-compatible handler; the real Lambda run is confirmed at Gate G6 once AWS infrastructure exists. Builders get no AWS credentials in P1.

## Deliverables
- `scan` implemented for the EDIFACT and X12 codecs: returns, per document, byte offset, length, message type or transaction set id, and the document count, plus the envelope header values needed for chunking; builds no trees and no field values.
- `tools/codec-bench/`: deterministic input generators (seeded) for every codec, including EDIFACT ORDERS interchanges of 5 KB messages and the invented X12 set; a runner that measures throughput (MB per second), documents per second and peak memory (RSS and heap high-water mark) per codec for parse, serialize and scan; output as JSON and a Markdown report.
- A Lambda-compatible handler entry (`handler.ts`) that runs the same benchmark and returns the JSON, so it can run on a 1,024 MB arm64 Lambda without code changes; that run happens at Gate G6, not in this work package (Q-032).
- A memory cap for G1 runs: the runner starts each measured codec run in a child process capped at 1,024 MB (V8 heap limit set, and the run fails if RSS exceeds 1,024 MB), and records the cap in the JSON and the report (Q-032).
- `pnpm bench:codecs` root script; the report for the G1 run, made on an arm64 machine or CI runner, committed under `docs/benchmarks/codecs.md` with machine (CPU model, architecture, core count, memory), Node version, memory cap and date (Q-032).

## Acceptance criteria
- [ ] AC1 On every EDIFACT and X12 golden input, `scan` returns the same document byte ranges and count as a full parse (REQ-ENG-008).
- [ ] AC2 `scan` builds no trees: on a generated 50 MB EDIFACT file with more than 500 documents, peak heap growth during scan stays under a fixed bound documented in the test and far below full-parse growth (REQ-ENG-008, NFR-06).
- [ ] AC3 Peak memory of a full parse stays under four times file size for EDIFACT, X12, CSV and fixed on generated files up to 50 MB, measured in a separate process per run (REQ-GRM-005, NFR-06).
- [ ] AC4 The report lists, per codec, MB per second and peak memory for parse and serialize, plus documents per second for 5 KB EDIFACT ORDERS messages, and states the machine it ran on (REQ-GRM-014, section 18 minimum "Throughput and memory per codec reported").
- [ ] AC5 The Lambda handler returns the same JSON shape as the local runner, verified by invoking it locally in a test (Q-032).
- [ ] AC6 Generated inputs are deterministic: the same seed gives byte-identical files (so G1 runs are comparable).
- [ ] AC7 `packages/edi-core` keeps 90% lines and branches; `tools/codec-bench` 80% (section 17).
- [ ] AC8 The report and JSON record the architecture, the machine and the memory cap, and mark a run as G1 evidence only when the architecture is `arm64` and every measured process was capped at 1,024 MB; a test covers both an accepted and a rejected run. The committed report comes from such a run (Q-032).

## Test plan
- Equivalence tests for scan against full parse; memory tests in child processes with `--expose-gc` so measurements are stable; a smoke run of the benchmark with tiny inputs in the normal test run, the full run only through `pnpm bench:codecs`.

## Out of scope
- Deploying anything to AWS or running the handler on a real Lambda (P6; confirmed at Gate G6 per Q-032); AWS credentials for builders; the chunk job split itself (WP-301, WP-303); editype sniffing (WP-302).
- Choosing D-01: the gatekeeper decides at G1 from this report.
- A Rust codec.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
