# 18. Factory work breakdown

Seven phases and 74 work packages take Spur from empty repo to v1.0. After Gate G0, three lanes run in parallel: EDI core and scripting, channels, and the console against mocked GraphQL. They converge at G5, then harden on AWS.

```mermaid
flowchart TB
  P0["P0 Foundations and contracts"] --> G0{{"G0 contracts approved"}}
  G0 --> P1["P1 EDI core"] --> G1{{"G1 golden suite"}} --> P2["P2 Scripting"] --> G2{{"G2 safe, fast"}} --> P3["P3 Engine"] --> G3{{"G3 holdout A"}}
  G0 --> P4["P4 Channels and digital twins"] --> G4{{"G4 holdout B"}}
  G0 --> P5["P5 API and console, mock API first"] --> G5{{"G5 holdout C"}}
  G3 --> G4 --> G5 --> P6["P6 AWS deployment and hardening"] --> G6{{"G6 holdout D, load, security: v1.0"}} --> P7["P7 v1.1"]
  P7 --> P8["P8 v1.2: access, webhooks, sync API, onboarding, visual mapper, MCP"] --> G7{{"G7 holdout E, P8 security: v1.2"}}
  G7 --> P9["P9 user documentation, starter kit, EDIFACT import in the console with layout detection, visual mapper drag and drop"] --> G8{{"G8 docs accurate, kit imports"}}
  G8 --> P10["P10 public landing page"] --> G9{{"G9 landing page accurate, accessible, self-contained"}}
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

P8 (v1.2) builds the eight features of `specs/backlog/P8.md`, decided by the spec owner on 2026-12-27 and 2026-12-28: X12 import and more EDIFACT directories, partner onboarding, archive and member removal, access management (email invitations, partner-scoped memberships, tenant identity providers), a synchronous validate and translate API, event webhooks, a visual mapper over mapping scripts (from the WP-710 spike), and an MCP server. Planning started before G6 closed; P8 work packages that change AWS infrastructure build on the P6 packages they name. Security-critical packages come first and the features build in parallel lanes: access (WP-801 to WP-810, WP-810b, WP-841), payload viewer (WP-842), trace landing (WP-843), webhooks (WP-811 to WP-814), MCP (WP-815 to WP-820, WP-839, WP-840), synchronous API (WP-821), archive (WP-822, WP-823), grammars (WP-824 to WP-826), onboarding (WP-827 to WP-829) and the visual mapper (WP-830 to WP-836). The spec owner decided questions Q-954 to Q-970 and change requests CR-087 to CR-093 on 2026-12-28; CR-094 (MCP payload access) was approved the same day. Gate G7 (section 17) closes the phase.

| WP | Work package | Depends on | Minimum acceptance criteria |
| --- | --- | --- | --- |
| **P8** | **v1.2** |  |  |
| WP-801 | Rate limits per API key and per user (Q-960) | 501, 513, 517, 604b, 010 | Over the limit: `RATE_LIMITED` with retry time; keys counted apart; fail open on store failure |
| WP-802 | `SecretStore.delete` and secret clean-up (CR-088) | 003, 604, 712 | Contract suite passes for every adapter; removed alert rules leave no secret |
| WP-803 | Remove a member (CR-087) | 505, 512, 533 | Last admin kept; removed user and their keys refused at once; audited |
| WP-804 | Email invitations: store, API, email (CR-089, Q-965) | 505, 532, 604, 604b, 803 | Hashed single-use 7-day token; accept needs matching verified email; same answer for every bad token |
| WP-805 | Email invitations in the console | 804, 512, 535 | Invite, pending list, accept page with safe return path; journey with Mailpit |
| WP-806 | Partner-scoped memberships: contracts, auth, monitoring (CR-090, Q-966) | 501, 504, 504b, 011, 505, 604 | Scope applied in search, stats, trace and actions; out-of-scope ids answer as another tenant's |
| WP-807 | Partner-scoped memberships: config paths, `setMemberScope`, cross-scope suite | 806, 502, 502b, 503, 505, 804 | Every schema field classified; scoped keys never exceed their creator |
| WP-808 | Partner-scoped memberships in the console | 807, 805 | Scope editor; scoped navigation; journey |
| WP-809 | Tenant identity providers: port, adapters, API, domain verification (CR-091, Q-967) | 603b, 604, 604b, 505, 711 | Client secret never stored; DNS TXT verification; one tenant per verified domain |
| WP-810 | Tenant identity providers: sign-in discovery, tenant binding, console | 809, 804, 506, 535, 711 | A tenant provider's users reach that tenant only; invitations refuse other tenants' providers |
| WP-810b | Auth-stack deploys keep tenant providers on the console client (Q-1067c, spec owner, 2026-12-30) | 810 | After a deploy resets the client, enabled tenant providers are restored and disabled ones are not; same lock as `setEnabled`; failure alarmed |
| WP-811 | Webhook subscriptions, URLs, signing secrets, snapshot (CR-092, Q-961, Q-962) | 802, 712, 012, 505 | URL and secret never returned after creation; snapshot carries subscriptions |
| WP-812 | Webhook events from the tracking stream and the `webhook` queue (CR-092) | 811, 312, 713, 301, 313 | One job per subscription per stream batch; stable event ids; no payload fields |
| WP-813 | Webhook delivery: signing, destination policy, retries, log, CDK | 812, 412, 531, 602, 605 | Reference verifier accepts; RFC 6890 ranges refused; 24-hour retries; 7-day log |
| WP-814 | Webhooks in the console | 813, 512 | Manage subscriptions, secret shown once, delivery log |
| WP-815 | MCP tool-call audit in the API (Q-959) | 513, 517, 505 | One audit entry per tool call; no arguments stored |
| WP-816 | MCP server: stdio, auth, manifest, first read tools (ADR-013, Q-954, Q-957, Q-958) | 815, 801, 517, 607, 504 | Licence and osv pass; persisted operations only; no payload field outside payload tools; no tenant input |
| WP-817 | MCP server: remaining read tools, resources, local tools | 816, 205, 516, 530 | Backlog read use cases covered; local tools confined to a root folder |
| WP-818 | MCP server: write tools with human confirmation (Q-955) | 817, 504b, 801, 815 | Retry, reprocess, resend only after elicitation; Operator and above |
| WP-819 | MCP server: hosted streamable HTTP with OAuth (Q-956) | 817, 818, 603b, 711 | Wrong issuer, audience, ID tokens and keys refused; session bound to one tenant |
| WP-820 | MCP server: hosted infrastructure, WAF, alarms | 819, 602b, 603, 605, 606 | Off by default; role without data access; WAF and runbook |
| WP-821 | Synchronous validate and translate (Q-963) | 801, 504c, 602b, 503 | Answers in the response; nothing tracked or stored; 1 MiB, 10 s and rate limits |
| WP-822 | Archive, restore and where-used (CR-087, Q-964) | 502, 502b, 503, 012, 522, 719 | Refused while referenced; out of lists and snapshot; traces still resolve |
| WP-823 | Archive and restore in the console | 822, 509, 515, 523 | Where-used dialog; "Show archived" filter; pickers exclude archived |
| WP-824 | `spur grammar import-x12` | 114, 120, 205 | Valid grammar YAML from invented templates; problems by row; CLI exit codes |
| WP-825 | Console "New grammar" with X12 import in the browser | 824, 510, 516 | Blank, copy and import; template never uploaded |
| WP-826 | More UN/EDIFACT directories, loaded per message (Q-969) | 111, 102 | New pack valid with manifest; cold start reads no new pack file |
| WP-827 | Clone partners, channels and routes (Q-968) | 509, 515, 530 | No secret or write-only field copied (property test) |
| WP-828 | New partner from a model partner | 827, 823, 502b, 504c | Resumable steps; archive what was created; secret hand-off for Admins |
| WP-829 | Partner go-live checklist | 509, 514, 539, 504 | Four items from existing queries, each linking to its fix |
| WP-830 | Visual mapper 1: mapping graph library (Q-970) | 710, 207, 206, 527 | Parenthesis gaps fixed; generate-and-compare property with no behaviour difference |
| WP-831 | Visual mapper 2: span-preserving printer | 830 | Unedited script prints byte-identical; comments kept |
| WP-832 | Visual mapper 3: grammar trees as handles | 830, 511, 206, 528 | Same docs as the code view; required markers; filter editor |
| WP-833 | Visual mapper 4: canvas, part 1 | 830, 832 | Drag a field onto a field adds a compiling write step in order |
| WP-834 | Visual mapper 5: canvas, part 2 | 833 | Function, guard and code nodes per the coverage table |
| WP-835 | Visual mapper 6: studio integration | 831, 834, 528 | Code and Visual tabs over one draft; no diff on unchanged save; viewer read-only |
| WP-836 | Visual mapper 7: keyboard, accessibility, journeys | 835 | Section 10 example built by keyboard and published; axe clean |
| WP-837 | Holdout runner support for set E: webhooks and synchronous calls (CR-093) | 813, 821, 314f, 314i, 314m | Webhook expectations with signature checks; `sync` steps |
| WP-837b | Holdout runner support for set E: the `mcp` step (CR-093) | 837, 818, 819, 840 | Scripted MCP client: tool results, role and elicitation refusals, no payload with the setting off, one audit entry per call |
| WP-838 | P8 security review, G7 checklist and report | 801 to 837, 810b, 837b, 839, 840, 841, 841b, 842, 843 | Every G7 item mapped to evidence; no open high or critical finding; Gate G7 |
| WP-839 | MCP payload access: tenant setting, enforcement, audit, console (CR-094, Q-957) | 816, 815, 711, 513 | Off by default; refused unless on and Operator or above; every read audited; off takes effect at once |
| WP-840 | MCP payload tools behind the tenant setting | 839, 817 | Trees and file contents up to 256 KiB, marked as data; no presigned URL to the model |
| WP-841 | Revoke a removed member's API keys (spec owner, 2026-12-29) | 803 | Keys revoked in the removal's transaction; re-adding never revives them; one audit entry per key |
| WP-841b | Key revocation hardening: explicit tenant filter, create-during-removal race (spec owner, 2026-12-29) | 841 | `revokeByCreator` filters by tenant with RLS bypassed; a key created during its creator's removal is revoked or refused |
| WP-842 | Payload viewer with a Format toggle (spec owner, 2026-12-29) | 504, 507, 508, 514 | Text payloads inline; Raw unchanged; Format whitespace-only; no HTML rendering; 256 KiB per load; Operator and above; audited as a download |
| WP-843 | Trace landing page and partner names on trace cards (spec owner, 2026-12-30) | 508, 806, 842 | `/trace` searches by ref, filename or id and lists recent inbound files for every role, within the partner scope; cards show partner names; the received file shows its documents' partners (Q-1047) |
| WP-845 | Search table, item codec and versioned upsert on DynamoDB (ADR-014, spec owner, 2027-01-01) | none | Entry, GSI and token items with tenant-prefixed keys; stale versions never overwrite; failed ids reported |
| WP-845b | Search query planner, paging and partner scope on DynamoDB | 845 | Contract suite `query` cases pass; same results as the memory adapter; scope never leaks; read budget (Q-1235) |
| WP-846 | Stats counters kept by upsert, and aggregate on DynamoDB | 845 | Whole contract suite passes; counters exact under retries and concurrency; scoped stats count once |
| WP-847 | Switch the API, indexer and local stack to DynamoDB search behind config | 845b, 846 | `SPUR_SEARCH_BACKEND` default `dynamodb`; lists and stats fresh within 5 s with no OpenSearch running; no backfill needed |
| WP-848 | CDK search table, grants and alarms; remove the OpenSearch domain | 847 | No domain or `es:` action in any template; indexer writes, API reads only; throttling and read-budget alarms with runbooks |
| WP-849 | Remove the OpenSearch adapter, query builder and dependency | 848 | No runtime OpenSearch code; dependency gone; contract suites pass |
| WP-849b | Remove OpenSearch from Compose, CI, tools and docs | 849 | Compose and CI run without the container; tools and runbooks updated |
| WP-850 | Spec and ADR edits for search on DynamoDB | 845b, 846 | Sections 4, 5, 6, 7, 15, 16, 17, 20 match ADR-014; ADR-005 superseded once ADR-014 is accepted |
| WP-851 | G6 load check for DynamoDB search at 10 million documents a month | 847 | Console queries within call and read-unit budgets on a seeded month; WRU per document measured; AWS form deferred (CR-131, Q-1243) |
| WP-852 | Aurora scale to zero in test: no reader, no RDS Proxy, one NAT gateway (spec owner, 2027-01-01) | none | Test pauses at 0 ACUs; pool closes idle connections; resume tolerated up to 25 s with `DATABASE_RESUMING` past it; staging and prod unchanged (Q-1244) |

P9 builds entry 1 of `specs/backlog/P9.md`, decided by the spec owner on 2026-12-27: a user guide (concepts, a first route in 15 minutes, each channel type, envelope settings, acknowledgements, a mapping cookbook, configuration promotion, and partner onboarding), a settings and error reference generated from the Zod schemas and the error catalogue (REQ-WEB-009), contextual help links from the console, and a starter kit config bundle imported with the existing preview and apply flow. The spec owner's decisions of 2026-12-31 add guides for access management, webhooks and the synchronous API, the MCP server, and getting grammars, with a UN/EDIFACT walkthrough (Q-1124, Q-1125). They also move the browser-based UN/EDIFACT directory import from the P7 backlog into P9 (WP-915 to WP-918). A later decision the same day replaces the hard-coded per-release table with layout detection from the directory's own files (WP-920), which the CLI importer and the console reader both use. Also on 2026-12-31 the spec owner added more drag and drop to the visual mapper (WP-921 to WP-924b, REQ-WEB-022 to REQ-WEB-025): reordering steps by drag, a function palette, replace or combine on a mapped field (Q-1171), and movable nodes whose positions are a comment block in the script (Q-1170). The spec owner decided both questions the same day. They build in that order because they change the same canvas, and each keeps the visual mapper's rules: edits through the graph library and printer, unchanged steps byte-identical, tests on save, Viewers read-only, and a keyboard and single-pointer alternative for every drag. Pages that describe the console wait for the finished P8 console (WP-828), and the P8 feature guides wait for the P8 security review (WP-838). The guide is Markdown under `docs/guide/`, built to a static site by `tools/docs-site` with one MIT dependency, and served by the console under `/docs` (Q-1123). Examples and the kit use invented data only: no ASC X12 transaction set (ADR-012) and no UNECE directory text (Q-1095). Gate G8 (section 17) closes the phase.

| WP | Work package | Depends on | Minimum acceptance criteria |
| --- | --- | --- | --- |
| **P9** | **User documentation and starter kit** |  |  |
| WP-901 | User guide skeleton and docs site build (Q-1123) | 001 | Deterministic build; broken link or anchor fails it; raw HTML escaped; license and osv gates pass with `marked` only |
| WP-901b | Hide planned guide pages and build notes (spec owner, 2026-12-31) | 901 | Planned pages absent from the site, navigation and index; links to them render as text; removing the marker publishes; no WP, Q or CR id on a published page; home page without build notes |
| WP-901c | Fix the reference generator timeout and the mapping audit id flakes (spec owner, 2026-12-31) | 901 | Audit test passes with ids containing `caf` and fails when the audit holds the source; determinism test fails on a random type order and takes about half the time |
| WP-902 | Field descriptions in the channel, envelope and partner settings schemas | 401, 509, 703b, 704, 708, 714, 317 | Every field described; validation unchanged (schema snapshot without descriptions); console forms show the text |
| WP-903 | Generated reference: channel settings, envelope settings, partner attributes, error codes | 901, 902 | Every registered type and direction, envelope variant and error code covered; staleness test; console form schemas byte-identical |
| WP-904 | Concepts, a first route in 15 minutes, and an up-to-date README (Q-1124) | 901, 903, 310, 509, 511, 515, 823, 827, 828, 843 | Stack journey performs the tutorial's steps with its values in under 15 minutes; README matches the code; no release claim (Q-1092) |
| WP-905 | A guide for each channel type | 903, 401 to 407, 409, 410, 412, 413, 415, 531, 539, 707, 708, 716 | Every registered type has a section linking its reference; filename template examples rendered by the real code; documentation hosts and addresses only |
| WP-906 | Envelope settings, control numbers, merging and acknowledgements (Q-1125) | 903, 306, 308, 317, 522b, 703b, 704, 714, 827, 828 | Envelope examples equal the real writer's output; no X12 transaction set layout or UNECE text |
| WP-907 | Mapping cookbook with tested recipes | 901, 205, 206, 511, 527, 528, 318, 319, 835, 836 | Every recipe compiles against the public SDK and passes its test cases in `pnpm verify`; page code equals the recipe file |
| WP-908 | Configuration promotion and partner onboarding guide | 901, 903, 512, 522, 522c, 537, 538, 607, 719, 823, 827, 828, 829 | CLI usage, bundle file list and guided flow steps tied to the code by tests; secrets never exported or cloned, stated |
| WP-909 | Starter kit: sample partners, channels and routes as an importable config bundle (Q-1125) | 901, 310, 522, 522c, 537, 538, 607, 719, 827, 828 | Empty tenant: only creates, apply succeeds, samples produce expected outputs; beside the seed: no deletes; deterministic zip; no EDIFACT or X12 transaction set content |
| WP-909a | X12 profiles set GS01 for transaction sets Spur cannot derive (Q-1181, spec owner, 2026-12-31) | 906 | `functionalIds` takes any three-character set id; derived sets and `FA` refused (Q-1193); outbound ZZ1 enveloped and grouped by the configured GS01; old refusal kept without it; acknowledgements match; goldens unchanged |
| WP-910 | Contextual help links in the console, and the guide served under `/docs` (Q-1123) | 901, 903 to 909, 912 to 914, 918, 919, 507, 509, 512, 534, 535, 828, 829, 843 | Every link target exists (index test); every screen has a help link; `/docs` signed out, no script, axe clean in both themes |
| WP-911 | Documentation accuracy review, clean-room scan, G8 checklist and report | 901 to 910, 912 to 924, 924b, 838 | Every G8 item mapped to evidence; every page reviewed against behaviour; clean-room scan passes; Gate G8 |
| WP-912 | Access management guide (Q-1124) | 901, 903, 512, 711, 803 to 810, 810b, 841, 841b, 838 | Role table tied to the console's role rules by a test; every access claim backed by a test; fake values only |
| WP-913 | Event webhooks and the synchronous validate and translate API (Q-1124) | 901, 903, 801, 811 to 814, 821, 838 | The guide's verifier accepts real and rotation signatures and rejects a changed body, a wrong secret and an old timestamp; examples parse with the schemas |
| WP-914 | MCP server guide: local and hosted (Q-1124) | 901, 903, 815 to 820, 837b, 839, 840, 838 | Tool list equals the manifest (roles, confirmation flags); payload setting and hosted switch match the code |
| WP-915 | A shared, browser-safe UN/EDIFACT directory parser (moved from the P7 backlog) | 111, 826 | Importer goldens and D96A fingerprint unchanged; no I/O in the new package; D.01B borrowing and UGH/UGT `skipped` kept |
| WP-916 | Saving an imported grammar's code lists from the browser (Q-1103 item) | 825, 515, 523 | X12 import saves its code lists; existing lists kept unless replaced; no schema change (or a CR) |
| WP-917 | Reading a UN/EDIFACT directory zip in the browser | 915, 920, 825 | Nested zips and `.EXE` data read, never run; size, count, depth, ratio and path limits; members and layout decided only by WP-920's discovery, no release table; nothing uploaded; `fflate` passes the license gate |
| WP-918 | "New grammar" with UN/EDIFACT directory import in the console | 916, 917, 920, 825, 510, 516 | Tenant-only grammar draft and code lists from an invented fixture; add-files and choose steps from discovery's refusals; skipped messages not pickable; Developer and Admin only; axe clean |
| WP-919 | Getting grammars: samples, X12 definitions, and a UN/EDIFACT walkthrough (Q-1124, Q-1125) | 901, 903, 904, 907, 111, 205, 510, 516, 523, 824 to 826, 915 to 918, 920 | Executable walkthrough over invented fixtures; CLI and browser paths; `SPUR_EDIFACT_PACKS` and lookup order tied to the code; no UNECE text |
| WP-920 | Detect a UN/EDIFACT directory's layout from its files (spec owner, 2026-12-31) | 915 | Roles found by name pattern in both `TR..` and `ED..` styles and an invented unknown release; release checked against the messages' own version; missing or ambiguous roles refused with a typed error listing candidates; service files only from the input, origin in the manifest; gaps skipped per message; checksums optional; importer goldens and D96A fingerprint unchanged |
| WP-921 | Visual mapper drag and drop 1: drag to reorder steps | 833, 834, 835, 836 | Drop targets are exactly `canMoveStep`'s allowed places, on the canvas and in the step list; off with the reason when moves are off; unmoved steps byte-identical; reorder property with equal sandbox outputs; "Move to" and keyboard alternatives, announced; journeys and axe |
| WP-922 | Visual mapper drag and drop 2: drop on a mapped field, replace or combine with a confirm step (Q-1171) | 921 | Drop, connection, M and the form ask before changing a mapped field; cancel changes nothing; replace equals today's join; combine per Q-1171; order-bound removal warned; property: compiles, only the target step changes; journeys and axe |
| WP-923 | Visual mapper drag and drop 3: function palette | 922 | Every `FunctionSpec` kind inserted by edge or output field drop as compiling code in the same write; counters only on fields; only the target step changes; place mode by click or keyboard; property; journeys and axe; Viewers see no palette |
| WP-924 | Visual mapper drag and drop 4: movable nodes, part 1, the layout block in the script (Q-1170) | 921, 923 | `spur-layout` block after the default export parsed and printed byte-identical when unchanged; a move rewrites only the block; stable hashed node keys; `LAYOUT_BLOCK_MAX_BYTES`; bad or hand-edited block ignored with a warning; property: block never changes compilation or behaviour |
| WP-924b | Visual mapper drag and drop 4: movable nodes, part 2, the canvas (Q-1170) | 924 | Drag, Shift+arrows and "Move node" buttons, announced; a move is a draft change shown in the diff, tests on save; Reset removes the block; warning with computed layout for a bad block; Viewers see the layout, cannot move; journeys and axe |

P10 builds the public landing page the spec owner asked for on 2026-12-31, for people evaluating Spur: use cases, who can use it (kinds of organisation and the four roles), a feature tour with screenshots and short clips from the real console against invented data, how it works, and get-started links into the P9 guide (REQ-WEB-018 to REQ-WEB-021). The page is built by `tools/docs-site` with no new dependency and served by the console without sign-in beside `/docs`, the way WP-910 serves the guide. It is written against the finished guide, so its packages depend on the P9 pages they link and on WP-910's serving. The spec owner decided the planning questions on 2026-12-31: Q-1160 (`/welcome`), Q-1161 (stills plus short silent WebM clips, no new dependency), Q-1162 (size budget, clips included) and Q-1163 (organisations and get started). Examples use invented data only: no ASC X12 transaction set (ADR-012) and no UNECE directory text (Q-1095); nothing calls the product released or production-ready (Q-1092). Gate G9 (section 17) closes the phase.

| WP | Work package | Depends on | Minimum acceptance criteria |
| --- | --- | --- | --- |
| **P10** | **Public landing page** |  |  |
| WP-1001 | Landing page build: template, image and clip assets, link check and budgets (Q-1160 to Q-1162) | 901, 903 | Deterministic `pnpm landing:build`; guide links checked against `index.json`; no script or external request; clips muted, no autoplay, poster under reduced motion; axe WCAG 2.2 AA and keyboard in both themes; still and clip budgets enforced; forbidden release wording fails; no new dependency |
| WP-1002 | Landing page screenshots and clips by script from the console against the starter kit (Q-1161) | 1001, 909, 904, 507, 508, 509, 510, 511, 514, 835, 836, 842, 843, 308b | `pnpm landing:shots` produces every shot in both themes and every clip (Playwright video, WebM, no audio) with a manifest; a hand-made or edited image or clip fails the build; invented data only; within budget |
| WP-1003 | Landing page content: use cases, who can use it, feature tour, how it works, get started (Q-1163) | 1001, 1002, 901, 903 to 909, 912, 913, 914, 919 | Five parts in order; role table tied to the role rules; every link in the guide index; every claim in the register with evidence; accessible diagram; invented data, no X12 transaction set or UNECE text |
| WP-1004 | Serve the landing page from the console without sign-in, beside `/docs` (Q-1160) | 1001, 1003, 910, 901, 534, 535 | Signed out, security headers, no cookie, no script, same-origin requests only; guide links open under `/docs`; clips served with range support, start only on request, posters under reduced motion; axe and keyboard; transferred bytes within budget |
| WP-1005 | Landing page accuracy review, G9 checklist and report | 1001 to 1004, 911 | Every G9 item mapped to evidence; every statement reviewed; screenshots regenerated from the reviewed commit; Gate G9 |
