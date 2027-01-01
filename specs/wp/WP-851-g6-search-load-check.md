# WP-851: G6 load check for DynamoDB search at 10 million documents a month
Phase: P8 · Packages: tools/load-generator (seed-index, queries, report), docs/runbooks (g6-verification), docs/benchmarks · Depends on: WP-847
Requirements: NFR-04, NFR-05, NFR-10, REQ-SRCH-001; section 17 (G6); CR-131 (G6-local now, G6-full deferred); ADR-014; Q-1243 (open, provisional)

## Goal
A repeatable check that shows console lists and the dashboard stay fast and cheap on the
DynamoDB search table seeded with one month at 10 million documents (about 330,000 a day). It has
two forms:
- **Local, now.** It seeds `dynamodb-local` and measures what does not depend on the server's
  speed:
  - DynamoDB calls, items examined and consumed capacity per console query;
  - write units per document;
  - whether every query stays inside the read budget.
- **AWS, with G6-full (deferred by CR-131).** The same script against a test or staging table
  measures p95 latency for NFR-04, and `IndexLagSeconds` under load for NFR-05.

## Inputs
- `tools/load-generator/src/seed-index/` (`generate.ts`, `index.ts`), which seeds through the port
  today.
- `tools/load-generator/src/queries.ts` and `report/`.
- `docs/runbooks/g6-verification.md` (the NFR-04 step) and `docs/benchmarks/README.md`.
- The console's query set:
  - Inbound `file:in`;
  - Outbound `file:out` with `stage: [SENT]` and with `ackState: [OVERDUE]`;
  - Documents;
  - Errors `status: [ERROR]`;
  - palette refs, exact and prefix, and filename, over 400 days;
  - go-live's three filters;
  - a scoped member with 1 and with 50 partners;
  - `stats` over 24 hours (hourly), 7 days, 30 days and 400 days (daily), unscoped and scoped.
- ADR-014's cost model.

## Deliverables
1. `seed-index`:
   - A `--month-at <docs-per-month>` plan with the realistic mix already in `generate.ts`: files
     and documents, about 500 documents per file with some single-document files, error and
     overdue rates, and 200 partners with a skewed (Zipf) traffic share.
   - Versions per document as the pipeline writes them, sent through `upsert` in indexer-sized
     batches.
   - It records write units from `ReturnConsumedCapacity`, and transaction conflicts.
2. `queries`:
   - The console query set above, each run 50 times with the console's page sizes, paging 3
     pages deep for lists.
   - It records DynamoDB calls, items examined, consumed read units, wall time and whether the
     budget was hit, through the adapter's metrics hook.
3. The report is a Markdown table per query: calls (p50 and max), items, RRU, time (p50 and
   p95), budget hits. It also has the seed summary: documents, WRU per document, conflicts, table
   and GSI sizes. It compares against budgets in `tools/load-generator/src/search-budgets.ts`:
   - list first page: at most 10 calls and 60 RRU;
   - 400-day stats: at most 600 RRU;
   - WRU per document: at most 22.
4. Runbook:
   - `g6-verification.md` gains a step for this check, with its local equivalent.
   - The AWS form is marked deferred to G6-full, with an estimated cost: seeding 10 million
     documents at about 20 WRU each is about $125 of writes, plus storage for the days it is
     kept (SPEC-Q-1243).
5. `docs/benchmarks/README.md` records a local run. The PR includes that run's report.

## Acceptance criteria
- [ ] AC1 The local check seeds one month at 10 million documents a month into `dynamodb-local`.
  If the machine cannot hold that, it seeds a documented fraction (at least 1 million), and the
  report states the scale factor. The check completes with the report (CR-131).
- [ ] AC2 Every console query in the set meets its call and read-unit budget, and none hits the
  read budget. A query that does not fails the check and names the query (NFR-04, ADR-014).
- [ ] AC3 Measured WRU per document at most 22, with no transaction conflict reported as a
  failure (NFR-10).
- [ ] AC4 Stats results from the seeded table equal the memory adapter's over the same generated
  docs, for three windows (sampled at 1 million docs if the full month is too large for
  memory).
- [ ] AC5 The same command runs against AWS with `--target test|staging` and refuses prod. The
  runbook step gives the command, the expected cost and the clean-up (delete the seeded
  tenant's items by TTL, or redeploy the table in test).
- [ ] AC6 The report and budgets file are committed, and the g6 runbook test
  (`infra/cdk/test/g6-docs.test.ts` or equivalent) accepts the new step.

## Test plan
- Unit tests for the plan generator's mix and the budget comparison.
- One integration test seeds 20,000 docs and runs the query set against `dynamodb-local`.

## Out of scope
- Running the AWS form: it waits for G6-full and the spec owner's budget decision (CR-131,
  Q-1243).
- Changing budgets in the adapter itself (WP-845b owns `READ_BUDGET`).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
