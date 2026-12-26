# ADR-001: Language, runtime and monorepo toolchain

Status: Accepted (Gate G1, 2026-12-22)
Date: 2026-12-21
Deciders: spec owner (gatekeeper), Gate G1
Spec refs: D-01; CR-045; section 5 rows Language, Runtime, Monorepo, Lint and format, Tests, Local services; REQ-GRM-014; WP-113; Q-012

## Context
- Section 5 asks for one language end to end, so UI, API, engine and mapping SDK share types.
- D-01 (section 20) leaves the backend language open until Gate G1. The default is TypeScript throughout with `edi-core` behind an interface; the question is whether a Rust codec is worth its cost.
- REQ-GRM-014: codecs sit behind the `EditypeCodec` interface so a Rust implementation can replace them without touching callers. WP-113 benchmarks each codec on a 1,024 MB arm64 Lambda (MB per second, peak memory, documents per second for 5 KB ORDERS messages), and G1 uses the result to settle D-01.
- Throughput targets that the codec affects: NFR-01 (10 million documents a day), NFR-02 (1,000 documents a second for 15 minutes), NFR-10 (cost per million documents).
- NFR-13: clean clone to working console in under 10 minutes, all e2e tests offline, which needs local services for every AWS store.
- Section 17 PR gates require typecheck, lint and tests on every PR.

## Decision
Working decision until G1 (the spec's default):

| Area | Choice | Version policy |
| --- | --- | --- |
| Language | TypeScript, `strict`, ESM only; `edi-core` behind the `EditypeCodec` interface | Latest 5.x |
| Runtime | Node.js 24 LTS, arm64 | Lambda `nodejs24.x`, supported to April 2028 ([AWS](https://aws.amazon.com/about-aws/whats-new/2025/11/aws-lambda-nodejs-24)) |
| Monorepo | pnpm workspaces and Turborepo | Latest |
| Lint and format | Biome | Latest 2.x |
| Tests | Vitest, fast-check, Playwright, Testcontainers, k6 | Latest |
| Local services | Docker Compose: postgres, dynamodb-local, opensearch, an S3-compatible server under Apache-2.0 or MIT (chosen in WP-002), elasticmq, mock-oauth2-server, mailpit, greenmail, atmoz/sftp, pure-ftpd | Pinned image tags |

Versions are pinned in the lockfile and kept current by Renovate (amended by CR-045, below: Dependabot). MinIO is not used for the local S3 service (Q-012): the replacement must be under a permissive license and support presigned GET and PUT, ranged GET and user metadata.

Decided at Gate G1 (2026-12-22): TypeScript throughout, as the working decision above. The WP-113 arm64 benchmark (`docs/benchmarks/codecs.md`, G1 evidence: yes) shows about 2 ms of CPU per 5 KB EDIFACT message for parse and serialize, about four 1,024 MB Lambdas for the NFR-02 peak, and tokenize peaks of 1.03 to 2.11 times a 50 MiB input, under REQ-GRM-005's 4x. `edi-core` stays behind `EditypeCodec`, so a Rust codec remains possible; the real Lambda run is due at Gate G6.

Amended on 2026-12-26 (CR-045): Dependabot replaces Renovate, which was never installed. It proposes no release younger than 7 days (`cooldown`), and gate 7 exempts its exact GitHub App identity.

## Alternatives
- Rust `edi-core` via napi-rs (Lambda) and wasm-bindgen (browser). Not the default because the decision is deferred to G1 and rests on the WP-113 benchmark. The spec gives no other reason against it; REQ-GRM-014 keeps the door open through the `EditypeCodec` interface.
- All-Rust backend with async-graphql and rquickjs. Not the default: section 5's reason for TypeScript is shared types across UI, API, engine and SDK, which an all-Rust backend would give up between the Next.js front end and the backend. The spec gives no further reason.
- MinIO as the local S3 service (the original section 5 choice). Replaced by Q-012 because its server is AGPL-3.0 and its community image distribution changed in 2025.

## Consequences
- Every package is TypeScript strict ESM on Node 24 (AGENTS.md), built and tested through Turborepo and Biome, gated by `pnpm verify`.
- Codecs must stay behind `EditypeCodec` in `packages/edi-core` (Q-003), so a Rust codec is a drop-in replacement for callers.
- Integration tests use Testcontainers or random ports, so builders can run in parallel.
- Local services keep offline parity with AWS (NFR-13); adapters that need the AWS SDK take an endpoint override and talk to the local containers (Q-012).
- Risks from section 20: request costs at volume (codec speed affects Lambda cost); spec drift during the build.

## Revisit when
- Gate G1: the WP-113 codec benchmark (REQ-GRM-014) shows TypeScript codecs too slow or too memory-hungry for NFR-01, NFR-02 or the cost per million documents. Then D-01 moves to a Rust `edi-core` behind `EditypeCodec`.
- Lambda support for Node.js 24 nears its end (April 2028).
- WP-002 cannot find a permissive S3-compatible server that meets the Q-012 feature list.
