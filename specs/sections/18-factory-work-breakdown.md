# 18. Factory work breakdown

Seven phases and 74 work packages take Spur from empty repo to v1.0. After Gate G0, three lanes run in parallel: EDI core and scripting, channels, and the console against mocked GraphQL. They converge at G5, then harden on AWS.

```mermaid
flowchart TB
  P0["P0 Foundations and contracts"] --> G0{{"G0 contracts approved"}}
  G0 --> P1["P1 EDI core"] --> G1{{"G1 golden suite"}} --> P2["P2 Scripting"] --> G2{{"G2 safe, fast"}} --> P3["P3 Engine"] --> G3{{"G3 holdout A"}}
  G0 --> P4["P4 Channels and digital twins"] --> G4{{"G4 holdout B"}}
  G0 --> P5["P5 API and console, mock API first"] --> G5{{"G5 holdout C"}}
  G3 --> G4 --> G5 --> P6["P6 AWS deployment and hardening"] --> G6{{"G6 holdout D, load, security: v1.0"}} --> P7["P7 v1.1"]
```

Core, channels and console start together after G0, and the console builds against the mock API until the engine lands. Gates G3, G4 and G5 close in that order, then everything converges on AWS for G6.

## Work packages

The planner expands each row into `specs/wp/WP-xxx.md` using the template in section 19. Acceptance criteria here are the minimum; the planner adds detail from the cited sections.

| WP | Work package | Depends on | Minimum acceptance criteria |
| --- | --- | --- | --- |
| **P0** | **Foundations and contracts** |  |  |
| WP-001 | Monorepo scaffold, CI, Biome, Vitest, license and osv gates | none | `pnpm verify` green; CI on PR; a GPL test dependency fails the gate; MIT LICENSE file and MIT license field in every package.json |
| WP-002 | Docker Compose local stack and health script | 001 | All services healthy in under 2 minutes; ports documented |
| WP-003 | Ports package, memory and local adapters, port contract suites | 001, 004 | Interfaces from section 4; every adapter passes its suite |
| WP-004 | Domain package: ids, error catalogue, state machine, Zod config schemas | 001 | Table-driven tests reject every illegal transition |
| WP-005 | Configuration database schema, migrations, RLS, seed data | 002, 004 | Migrate up from empty, re-run is a no-op; tenant A cannot read or write tenant B |
| WP-006 | Grammar JSON Schema v1, types, one sample grammar per editype | 004 | Samples validate, documentation fields included; 20 invalid fixtures rejected with paths |
| WP-007 | Mapping SDK contract and API Extractor report | 006 | Report committed; section 10 example type-checks |
| WP-008 | GraphQL schema v1 with stub resolvers and a mock server | 004 | SDL committed; every query answers from mocks |
| WP-009 | ADRs 001 to 012 from sections 5 and 20 | 001 | Human approval: Gate G0 |
| WP-010 | Tracking store: key design, item codecs, DynamoDB and memory adapters | 003, 004 | Keys of section 7 frozen; adapters pass the TrackingStore suite against DynamoDB Local |
| WP-011 | Search index: template, tenant-scoped query builder, OpenSearch and memory adapters | 003, 004 | Every filter in `ArtifactFilter` served; tenant filter test (REQ-SRCH-002) |
| WP-012 | Config snapshot compiler and loader | 003, 005, 010 | Snapshot rebuilt on every config change; workers load by version |
| **P1** | **EDI core** |  |  |
| WP-101 | Tree model and path engine | 004 | Grammar of section 9 parsed; 100% branch coverage on path parser |
| WP-102 | Grammar loader: overlays, compiled structure automaton, cache | 006, 101 | Overlay rules of REQ-GRM-002; linear matching benchmark |
| WP-103 | Charset and decimal utilities | 001 | All REQ-GRM-009 charsets round trip |
| WP-104 | CSV codec | 102, 103 | Header, quoting, record-type column; golden cases |
| WP-105 | Fixed-width codec | 102, 103 | Record id by position, padding, alignment; golden cases |
| WP-106 | JSON codec | 102 | Grammar-driven and schemaless modes; golden cases |
| WP-107 | XML codec, streaming | 102, 103 | Namespaces, attributes, pretty and compact output; golden cases |
| WP-108 | EDIFACT codec and envelope | 102, 103 | UNA, release char, counts, references (REQ-GRM-007) |
| WP-109 | X12 codec and envelope | 102, 103 | ISA separator detection, counts, control numbers (REQ-GRM-008) |
| WP-110 | Validation error model and messages | 102 | Every error carries the fields in REQ-GRM-004 |
| WP-111 | EDIFACT directory importer and D96A pack | 006, 108 | Every D96A message generates a valid grammar with names and descriptions; 10 spot checks vs directory text |
| WP-112 | Golden and property suites across codecs | 104 to 109 | Gate G1 conditions |
| WP-113 | Codec benchmark and envelope-scan fast path | 108, 109 | Throughput and memory per codec reported; input to decision D-01 |
| **P2** | **Scripting** |  |  |
| WP-201 | Script compiler with import allowlist and source maps | 007 | Disallowed import fails; stack traces map to TS lines |
| WP-202 | QuickJS host: limits, interrupts, bridge, runtime reuse per chunk | 201 | REQ-SCR-002 to 004 |
| WP-203 | In-sandbox SDK runtime (Doc, DocNode) | 101, 202 | SDK conformance suite identical in Node and sandbox |
| WP-204 | Context services: codes, counters, state, clock, log | 010, 202 | Side effects roll back on failure; idempotent counters |
| WP-205 | Mapping test bench library and `spur mapping test` | 203, 204 | Diff output for failing cases; exit codes for CI |
| WP-206 | Grammar-generated TypeScript types | 102, 007 | Wrong path or field in a mapping fails type-check; hover shows grammar documentation |
| WP-207 | Sandbox security and performance suites | 202, 203 | Gate G2 conditions |
| **P3** | **Engine** |  |  |
| WP-301 | Job framework: ingest, process, flush, deliver; leases, chunking, batching, tracing | 003, 010 | REQ-ENG-002 to 009 under duplicate delivery |
| WP-302 | Receive in the ingest job, dedupe, editype sniffing | 301 | Store-first; duplicate policies |
| WP-303 | Parse, splitting, chunk objects, partner resolution | 301, 108, 109, 012 | Byte-range documents; `.cdx` format of REQ-BLOB-005 |
| WP-304 | Translation rule resolver and save-time ambiguity check | 005, 012 | Scoring table of section 12; ties rejected on save |
| WP-305 | Translate with outputs and chaining | 205, 303, 304 | Outputs, skip, fail, chain depth limit |
| WP-306 | Envelope, merge batches, flush job, control numbers | 305 | `none`, `per-run`, `window` correct under concurrency |
| WP-307 | Deliver job, backoff, receipts | 301, 401 | Backoff schedule; temp-name upload; ack expectation set |
| WP-308 | Acknowledgement generation and matching, overdue sweep | 306 | 997, 999, CONTRL generated and matched via GSI1 |
| WP-317 | Partner acknowledgement settings (CR-032) | 307, 502 | A file expects an acknowledgement only when the partner setting is on; an empty deadline falls back to the tenant default, then 24 hours |
| WP-309 | Runs and modes: schedule, manual, retry, reprocess, resend | 302 to 308 | Every mode in section 8 |
| WP-310 | Local runner and `spur run` | 309, 313 | `pnpm dev` processes a dropped file end to end |
| WP-311 | Housekeeping and sweeps | 309 | Stuck leases, overdue acks, lost sends |
| WP-312 | Indexer: in-process and Streams entry points | 011, 301 | Out-of-order records never regress state; lag metric emitted |
| WP-313 | S3 and SQS adapters for the local stack (adapters-aws, endpoint overrides) | 003 | BlobStore and JobQueue suites pass against the local S3 server and ElasticMQ |
| WP-314 | Holdout runner (`tools/holdout-runner`), local first, AWS staging at G6 (Q-253) | 310, 522 | Runs the scenarios of `specs/holdout-format.md` from a path outside the repo; pass-rate report per set, failures by scenario and symptom only |
| WP-315 | Exact run counts in the tracking store (CR-031) | 010, 301 | Counts survive a crash after every write and duplicate deliveries; a snapshot never shows a false zero |
| WP-316 | Chunks for large JSON arrays (Q-265) | 302, 303 | A JSON array of more than 500 elements is processed in full, each element once |
| **P4** | **Channels** |  |  |
| WP-401 | Channel framework, settings schemas, secrets, test connection | 003 | REQ-CH-004, 005, 007 |
| WP-402 | `s3` and `localdir` | 401 | Event and poll paths |
| WP-403 | `sftp` with host key pinning | 401 | REQ-CH-002, 006 against twin |
| WP-404 | `ftp` and `ftps` | 401 | Explicit and implicit TLS, passive mode |
| WP-405 | `http-in` and `http-out` | 401 | REQ-CH-008, 009 |
| WP-406 | `smtp`, `imap`, `pop3`, `ses-in` | 401 | Attachments in and out against twins |
| WP-407 | `as2` via Transfer Family, local stub | 401 | Send, receive, MDN status recorded |
| WP-408 | Partner simulator personas and load generator | 402 to 406 | Personas of section 17; Gate G4 with 310 |
| WP-409 | AS2 receipts for files sent under their own names (Q-264) | 407, 307 | A receipt that names the copy is recorded on its file artifact |
| WP-410 | Outbound sends stop at the deliver time limit | 307, 409 | No adapter is still sending after the limit; the file is retried on the schedule |
| **P5** | **API and console** |  |  |
| WP-501 | API server wiring: auth, tenant scope, DataLoader, errors, entry points | 005, 008 | REQ-API-002 to 007 |
| WP-502 | Config resolvers for partners and channels, snapshot publish on change | 501, 012 | CRUD with audit and validation errors |
| WP-502b | Route and translation rule resolvers, ambiguity check | 502, 304, 522 | No save, member change, reactivation or import can make two rules tie |
| WP-503 | Grammar and mapping resolvers | 501, 205 | parseSample, testMapping, publish rules |
| WP-504 | Monitoring resolvers and actions | 501, 309, 312 | REQ-API-011; filters, trace, stats, bulk actions return runs |
| WP-505 | Admin resolvers | 501 | Users, keys, audit, bundles |
| WP-506 | Web shell: auth, tenant routing, layout, design system | 008 | REQ-WEB-001 to 004, 007 |
| WP-507 | Monitoring screens | 506 | Dashboard, Errors, Inbound, Documents, Outbound, Runs, search |
| WP-508 | Trace view | 506 | Lineage graph and timeline |
| WP-509 | Config screens | 506 | Schema-driven channel forms; route dry run |
| WP-510 | Grammar editor | 506 | Schema validation, tree preview, parse sample |
| WP-511 | Mapping studio | 506, 206 | Section 14 behaviour, grammar hints included |
| WP-512 | Admin screens | 506 | Users, keys, bundles with diff, audit; Gate G5 |
| **P6** | **AWS and hardening** |  |  |
| WP-601 | CDK: network, NAT EIPs, Aurora, RDS Proxy, DynamoDB, OpenSearch, S3, KMS, secrets | 009 | Synth and deploy to test account |
| WP-602 | CDK: API, job Lambdas, queues, scheduler, inbound edge, indexer | 601 | Job queues with DLQs; Streams wired to indexer |
| WP-603 | CDK: web via OpenNext, Cognito, domains, WAF | 601 | Sign-in works in test account |
| WP-604 | AWS adapters | 003, 010, 011 | Port contract suites pass against real AWS in test account |
| WP-605 | Observability, alarms, dashboards, runbooks | 602 | Every alarm has a runbook |
| WP-606 | CI/CD and migration Lambda | 602 | Tag to staging to prod with approval |
| WP-607 | Config bundles and CLI push and pull | 505 | Export, diff, apply round trip between accounts |
| WP-608 | Load, chaos, cost and security testing | 605, 606 | NFR-01 to NFR-10 measured; Gate G6: v1.0 |
| WP-609 | Analytics: Firehose to Iceberg, Athena workgroup | 602 | Daily partitions queryable; sample report |
| WP-610 | Script runtime on Lambda: REQ-SCR-014 benchmark and D-05 decision (Q-251) | 602, 604 | `tools/script-bench` run on a 1,024 MB arm64 Lambda in the test account; report committed; D-05 decided; if the budget is missed, the isolated-vm adapter passes the escape suite and the benchmark; the sandbox escape suite and script-runtime timing tests verified stable under load (WP-207 review follow-ups: 200 ms CPU-budget cases, the AC4 "no reply to a bridge call" sighting) |

P7 (v1.1) adds the `idoc`, `tradacoms`, `xlsx` and `template` editypes, the `database` channel, a Fargate path for large files, and a spike on visual mapping.
