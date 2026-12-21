# ADR-007: Compute for the process stage

Status: Proposed — decide by G6
Date: 2026-12-21
Deciders: (gatekeeper to fill in)
Spec refs: D-04; section 4 Lambda topology; NFR-01, NFR-02, NFR-03, NFR-10

## Context
- D-04 (section 20) asks which compute runs the process stage under steady load.
- Section 4: one Lambda per job queue with an SQS event source, batch size 10 with partial batch responses, a DLQ with `maxReceiveCount` 5 on every queue, and reserved concurrency on `job-deliver` and `poll-channel`. Lambda handlers are thin wrappers, and local entry points call the same functions (REQ-ARC-005).
- Section 2 goal: serverless by default, nothing always-on in AWS except the database and NAT.
- Targets: NFR-01 (10 million documents a day), NFR-02 (1,000 a second peak), NFR-03 (p95 under 30 seconds end to end), NFR-10 (cost per million documents; budget fixed at G6 from the load test).

## Decision
Working decision until G6 (the spec's default): Lambda with SQS batching.

## Alternatives
- ECS Fargate consumers for process and deliver, same handlers. Not the default; the spec gives no reason against it beyond deferring the choice to the G6 load-test cost per million documents. Section 2's serverless-by-default goal favours Lambda.

## Consequences
- Handlers stay free of Lambda specifics so the same code can run in a Fargate consumer; `JobConsumer` in `packages/ports` already serves the long-running local process.
- Lambda limits apply: files above the size cap (default 50 MB) fail with `FILE_TOO_LARGE` in v1; a Fargate path for large files is v1.1.
- Risks from section 20: request costs at volume; Lambda limits for very large files.

## Revisit when
- Gate G6: the load test's cost per million documents (NFR-10) shows Fargate consumers for process and deliver are cheaper under steady load, or Lambda misses NFR-01 to NFR-03.
