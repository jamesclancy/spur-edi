# Gate G1 report: EDI core

Prepared by: Integrator station · Date: 2026-12-22 · Commit: `ff73b35` (origin/main)
Spec refs: section 17 "Phase gates" and "Test layers", section 18 P1 (WP-101 to WP-117), section 20 D-01 and D-10

The gatekeeper decides. You approve Gate G1 by merging this PR.

Tests ran on `9d77d97`. The only later commit on `main`, `ff73b35` (#95), changes two question files (Q-139, Q-140) and no code.

## Recommendation: NO-GO, until three decisions are made

All three G1 conditions pass their automated checks. The 100,000-case property run is green, and so are the D96A pack and the golden suite. One thing stops a clean GO: the X12 golden and property suites are green only because they skip field validation on the `ISA` and `GS` segments (Q-216). Q-216 asks for a decision "before Gate G1".

The skipped checks also hide a defect in shipped code, beyond the sample grammar. `packages/grammar/src/import/x12/envelope-records.ts` is the X12 envelope that Spur ships under ADR-012, and the WP-114 importer adds it to every imported grammar. It has the same rules as the sample grammar:

- ISA02 and ISA04 are required with 10 characters, but they are blank in real interchanges.
- ISA06 and ISA08 need 15 characters, but the codec trims their padding.
- ISA10 and GS05 use the format `HHMM`. In the Q-034 token language `MM` is the month, so `1200` fails.

So every real X12 interchange would fail field validation on its envelope header.

The gate turns to GO when the gatekeeper does three things:

1. **Answers Q-216.** I recommend option 1(a): fix both the sample grammar and `envelope-records.ts`, then drop the exemption in the suites. That means `HHmm`, ISA02 and ISA04 optional, and no `min` on the padded ISA fields. It is a small fix work package (WP-006, WP-109 and WP-114 scope) and does not touch a frozen contract. For point 2, I recommend 2(a): accept `ENVELOPE_INVALID` from X12 and `PARSE_STRUCTURE` from CSV and fixed-width. If the gatekeeper picks 1(c) instead (keep the exemption and fix it before P3), the defect has to be tracked as a pre-P3 blocker. G1 could then be GO now.
2. **Settles D-01 (ADR-001).** The benchmark supports the default: TypeScript throughout, with `edi-core` behind `EditypeCodec`. See "Codec benchmark and D-01" below.
3. **Settles D-10 (ADR-012).** The default is that X12 definitions are supplied by the customer and imported. WP-114 delivered the importer and template, so the default works. No licence offer or legal review exists that would change it.

At G0, the gatekeeper's decisions were recorded in the gate PR before merging. These three can be handled the same way.

## Pass conditions (section 17, G1)

| Condition | Status | Evidence |
| --- | --- | --- |
| Golden suite green for all v1 editypes | **Met, with the Q-216 exemption** | `@spur/test-fixtures`: 145 tests pass. It covers the six v1 editypes that have grammars (Q-030; `raw` belongs to P3) through the full pipeline: codec, structure and the WP-110 field validator. Cases per editype, all with input, expected tree and expected output: <br>- edifact: 20 <br>- x12: 16 <br>- xml: 12 <br>- json: 12 <br>- csv: 12 <br>- fixed: 12 <br>Each editype has at least three cases that expect error issues (WP-112 AC1). <br>**Exemption:** the suites skip field issues on X12 `ISA` and `GS` segments only (`// SPEC-Q-216` in `packages/test-fixtures/test/pipeline.ts` and `packages/edi-core/test/property/helpers.ts`). Without it, every valid X12 case reports envelope field errors. |
| D96A pack generated and validated | **Met** | `packages/grammar-packs/edifact/D96A`: 125 message grammars (one per D.96A message), the `codes` folder and `manifest.json` with source release and SHA-256 per file (WP-111, PRs #77 to #80). <br>- `@spur/grammar-packs` `test:contract` (2 tests) checks the committed pack against the manifest and that regeneration is reproducible. <br>- `test` (44 tests) covers `parseGrammar` on all 125 messages, 11 spot checks against the directory text over five messages, and a hand-written ORDERS interchange through the WP-108 codec. <br>- `@spur/edifact-importer`: 49 tests. <br>Open, not blocking: Q-211 (download URL; the fetch checks checksums and fails safely) and Q-212 (`<id>_<n>` for repeated element ids). |
| Property tests green nightly | **Met (one run, started by hand)** | The `nightly` workflow had never run before this report. WP-112 merged today, and the 02:30 UTC schedule had not yet fired. I started it with `workflow_dispatch`: [run 51092515690](https://github.com/jamesclancy/spur-edi/actions/runs/51092515690) on `9d77d97`, **success** in about 6 minutes, `SPUR_PROPERTY_RUNS=100000`. <br>- Round trip: 100,000 generated trees per sample grammar (csv, edifact, fixed, json, x12, xml) <br>- Schemaless JSON: 100,000 documents <br>- Invalid mutations: 12 tests checking the REQ-GRM-004 fields <br>- Codec conformance and fuzzing: 21 tests <br>The X12 property helpers use the same Q-216 exemption. The first scheduled run is due 2026-12-23 02:30 UTC. PRs run the same suites at 1,000 cases inside `pnpm verify`. |

## Codec benchmark and D-01

`docs/benchmarks/codecs.md` (WP-113, PR #88) came from [codec-bench run 51086484889](https://github.com/jamesclancy/spur-edi/actions/runs/51086484889):

- Machine: GitHub arm64 Linux runner, 4 cores, 15.9 GiB, Node 24.24.0.
- Every measured process was capped at 1,024 MiB.
- It is marked "G1 evidence: yes", which is what Q-032 asks for as a stand-in for the 1,024 MB arm64 Lambda. The real Lambda run is confirmed at G6.

**The numbers support D-01.** None of the ADR-001 "Revisit when" triggers is hit:

- **Throughput.** On 5 KB EDIFACT ORDERS messages, one process parses 1,215 messages a second, serializes 886 and scans 19,454. That is about 1.95 ms of CPU per message for parse plus serialize. X12 takes about 1.4 ms (parse 1,372 a second, serialize 1,481).
  - NFR-02 (1,000 documents a second at peak) needs about two cores of codec time.
  - AWS gives a 1,024 MB Lambda about 0.58 vCPU (one vCPU at 1,769 MB). At that share, NFR-02 needs about four concurrent instances for the codec.
  - NFR-01 (10 million a day, about 116 a second on average) needs about 34,000 GB-seconds of codec time a day.
  - The codec is not the bottleneck at these rates.
- **Memory (REQ-GRM-005).** At the NFR-06 size of 50 MiB, tokenize peaks between 1.03 and 2.11 times the input for EDIFACT, X12, CSV and fixed-width. All are under the 4x limit. Parse and serialize peaks are higher (X12 parse reaches 53x on a 4 MiB whole-interchange tree). These peaks hold trees, which `MAX_TREE_NODES` bounds and the parse stage keeps to one document at a time (Q-191). REQ-GRM-005 does not cover them.
- **Envelope scan (REQ-ENG-008).** 98 MB/s for EDIFACT and 66 MB/s for X12, with small peaks. That makes chunk splitting cheap.

Caveats:

- The runner reports its CPU model as "unknown".
- Only memory was capped, not CPU. JavaScript runs on one thread, so each measured process used about one core.
- The slowest path is EDIFACT serialize at 4.5 MB/s, so about 11 s for a 50 MB file. That is within Lambda limits but worth watching at G6 (NFR-03, NFR-10).
- A Rust codec remains possible behind `EditypeCodec` (REQ-GRM-014) if G6 load tests show a need.

The benchmark also shows the Q-218 finding: one tokenize of 5 KB documents stops at `MAX_TREE_NODES`. The `orders` memory rows read "Complete: no". This does not affect D-01.

## Automated checks on this commit

| Check | Result |
| --- | --- |
| `pnpm verify`: typecheck, lint, test, test:contract, build, license gate, repo checks | Passed. 73 of 73 tasks. License gate: 775 package versions. Repo checks passed: package.json files, markers, ADRs, verify pipeline, CI workflow, EDI arithmetic. |
| `turbo run typecheck test test:contract --force --concurrency=4`, a fresh run with no cache | Passed. 68 of 68 tasks in 1 min 59 s. 3,901 tests passed, 156 of them contract tests. 14 skipped in `@spur/channels`. `@spur/edi-core`: 845 tests. |
| Contract checks | Passed. <br>- GraphQL schema contract (`@spur/graphql`) <br>- Mapping SDK API report (2) <br>- Grammar schema (6) <br>- Port contract suites (`@spur/adapters-local`, 141) <br>- Config snapshot (5) <br>- D96A pack (2) |
| `turbo run test:int --force --concurrency=4` with Testcontainers on rootless Podman | Passed. 21 of 21 tasks in 5 min 13 s. 456 tests passed, 3 skipped: <br>- db: 153 <br>- adapters-aws: 97 <br>- channels: 86 (3 skipped) <br>- api: 82 <br>- config-compiler: 26 <br>- stack-health: 5 <br>- partner-simulator: 5 <br>- load-generator: 2 |
| Nightly property suite at 100,000 cases | Success, run 51092515690 (see above) |
| CI on `main` | `ff73b35`: success (run 51094277719). `9d77d97`: failed on the known sftp flake (below), and its rerun was cancelled when #95 landed. |

### Flakes seen

- **`@spur/channels`, `REQ-CH-002 one poll lists, downloads and deletes over one connection and closes it`** (`test/sftp-adapters.test.ts`, unit tests over a memory session).
  - It failed `verify` in CI run 51092333441 on `9d77d97` with "expected 2 to be 1", and failed the same way earlier in run 51077029173.
  - It passed in both local runs and in the next `main` run.
  - This is the known recurring flake. It is in P4 code and does not bear on G1, but it fails `main` CI from time to time and should get a fix work package.
- The edi-core timing tests did not flake in any run here. None of my local runs needed a rerun.

## Coverage per package

Thresholds from section 17: grammar and edi-core need 90% lines and branches, and all other packages need 80%. `vitest.shared.ts` enforces each threshold on lines, branches, functions and statements, so a package below its threshold fails its `test` task. The figures come from the fresh `--force` run.

| Package | Threshold | Lines | Branches | Functions | Statements | Result |
| --- | --- | --- | --- | --- | --- | --- |
| **edi-core** | 90 | 99.70% | 95.73% | 100% | 99.34% | Pass |
| **grammar** | 90 | 100% | 95.17% | 100% | 99.81% | Pass |
| test-fixtures | 80 | 98.78% | 96.93% | 100% | 98.95% | Pass |
| tools/codec-bench | 80 | 99.73% | 92.57% | 98.03% | 99.05% | Pass |
| tools/edifact-importer | 80 | 99.58% | 93.80% | 100% | 99.16% | Pass |
| domain | 80 | 100% | 97.14% | 100% | 100% | Pass |
| ports | 80 | 100% | 100% | 100% | 100% | Pass |
| mapping-sdk | 80 | 100% | 100% | 100% | 100% | Pass |
| db | 80 | 92.24% | 84.79% | 90.09% | 92.26% | Pass |
| graphql | 80 | 97.63% | 85.67% | 95.56% | 95.50% | Pass |
| search | 80 | 100% | 99.18% | 100% | 100% | Pass |
| tracking | 80 | 96.71% | 92.14% | 94.78% | 96.65% | Pass |
| config-compiler | 80 | 98.43% | 94.61% | 96.93% | 98.31% | Pass |
| adapters-local | 80 | 98.21% | 94.75% | 97.76% | 97.68% | Pass |
| adapters-aws | 80 | 99.29% | 95.03% | 100% | 97.57% | Pass |
| channels | 80 | 94.18% | 87.97% | 89.32% | 92.48% | Pass |
| ui | 80 | 96.56% | 87.10% | 97.12% | 95.03% | Pass |
| apps/api | 80 | 91.20% | 84.08% | 88.40% | 90.30% | Pass |
| apps/web | 80 | 97.18% | 90.50% | 97.16% | 96.11% | Pass |
| tools/repo-checks | 80 | 98.85% | 87.41% | 95.83% | 96.64% | Pass |
| tools/stack-health | 80 | 99.42% | 89.74% | 94.93% | 98.45% | Pass |
| tools/load-generator | 80 | 93.10% | 95.38% | 80.39% | 91.41% | Pass |
| tools/partner-simulator | 80 | 96.40% | 93.04% | 90.14% | 95.77% | Pass |
| grammar-packs | n/a | n/a | n/a | n/a | n/a | Coverage turned off: generated pack, no source (44 tests and 2 contract tests pass) |

Packages close to their threshold, none of them P1:

- load-generator functions: 80.39% against 80%.
- apps/api branches: 84.08% against 80%.
- db branches: 84.79% against 80%.

## Holdout results

None. G1 uses no holdout set; holdout sets start at G3.

## Open change requests

| CR | Status | Subject | Bears on G1 |
| --- | --- | --- | --- |
| CR-024 | proposed | No query lists partner groups (`apps/api/schema.graphql`) | No. P5, with an interim fix already in WP-509. |

CR-001, CR-020 and CR-025 are approved and applied:

- `MappingVersion.mapping` is in the SDL.
- `presignPut` takes `meta`.

## Open questions

Eleven are open. Each has a conservative reading in the code. Q-139 and Q-140 were answered in #95.

| Question | Subject | Bears on G1 | Needed by |
| --- | --- | --- | --- |
| **Q-216** | X12 sample envelope rules; foreign-input issue codes | **Yes.** The golden and property suites use an exemption, and the same rules sit in the shipped X12 envelope (`envelope-records.ts`). | **Before G1** (as the question says). Recommended: 1(a) and 2(a). |
| Q-218 | One tokenize stops at `MAX_TREE_NODES`: about 5.4 MB EDIFACT, about 14.6 MB X12 | No. The codecs behave as specified. This is an engine design question. | Before WP-301 and WP-303 start (P3). The suggested option 1 (parse one scanned document range at a time) with option 2's byte guard looks right. |
| Q-214 | Where an imported X12 grammar keeps ST01 and the X12 version | No | Before imported grammars carry real traffic (P3) |
| Q-210 | Byte order of BOM-less plain UTF-16 in the CSV and XML readers | No. Fixed-width reads big-endian per RFC 2781. | Before P3, low risk |
| Q-209 | A leading U+FEFF in CSV and fixed-width output | No | Before P3, low risk |
| Q-211 | D.96A download URL, source of UNH/UNT/UNS, import command name | No. The fetch fails safely on a checksum mismatch. | Any time |
| Q-212 | Element ids repeated in one segment or composite (`<id>_<n>`) | No | Before mappings address D96A fields by id (P2 or P3) |
| Q-147 | Config screens for Operators and Viewers | No (P5) | P5 |
| Q-213 | Admin API details | No (P5) | P5 |
| Q-215 | Bundle codes and export scope | No (P5) | P5 |
| Q-217 | Config import details | No (P5) | P5 |

## Decisions due at G1

| ADR | Decision | Status | Evidence |
| --- | --- | --- | --- |
| ADR-001 (D-01) | Backend language | Proposed, decide by G1 | The benchmark above supports the default: TypeScript, `edi-core` behind `EditypeCodec`. |
| ADR-012 (D-10) | X12 definitions | Proposed, decide by G1 | The default (customer-supplied, imported) is delivered by WP-114 (#83). No licence offer is on record. |

## Work packages and open PRs

All 17 P1 work packages are merged:

| Work package | PR |
| --- | --- |
| WP-101 | #24 |
| WP-102 | #31 |
| WP-103 | #28 |
| WP-104 | #50 |
| WP-105 | #49 |
| WP-106 | #37 |
| WP-107 | #51, with fixes #58 and #66 |
| WP-108 | #53 |
| WP-109 | #52 |
| WP-110 | #35 |
| WP-111 | #77, #78, #79, #80 |
| WP-112 | #85 |
| WP-113 | #88, with the arm64 benchmark workflow #89 and node-limit test timeout #90 |
| WP-114 | #83 |
| WP-115 | #62 |
| WP-116 | #60 |
| WP-117 | #70 |

Open PRs that are not merged. None is a P1 work package:

| PR | Title |
| --- | --- |
| #97 | feat(web): add documents, outbound and runs screens (WP-514) |
| #96 | ci: run integration tests on every pull request (WP-002) |
| #93 | feat(web): link monitoring to per-item config paths (WP-521) |

## Follow-ups

1. A fix work package for Q-216 1(a), covering the X12 sample grammar, `envelope-records.ts` and the WP-114 template golden files. It removes both `SPEC-Q-216` exemptions in the suites.
2. Decide Q-218, Q-214 and Q-210 before WP-301 and WP-303 start.
3. Fix the sftp `REQ-CH-002` flake in `@spur/channels`.
4. Check that the first scheduled `nightly` run (2026-12-23 02:30 UTC) is green.
5. Rerun the codec benchmark on a real 1,024 MB arm64 Lambda at G6 (Q-032).

## Sources consulted

- `AGENTS.md`
- Spec sections 9, 16, 17, 18 and 20
- `specs/adr/` (ADR-001, ADR-012, index), `specs/cr/`, `specs/questions/`
- `specs/wp/` (WP-101 to WP-117)
- `specs/gates/G0-report.md`
- `docs/benchmarks/codecs.md`
- `.github/workflows/nightly.yml`
- `packages/grammar/src/import/x12/envelope-records.ts`
- Output of `pnpm verify`, `turbo run typecheck test test:contract --force` and `turbo run test:int --force`
- `gh pr list`, `gh run list` and `gh run view` for this repository
