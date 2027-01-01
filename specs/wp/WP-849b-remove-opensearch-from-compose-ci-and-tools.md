# WP-849b: Remove OpenSearch from Compose, CI, tools and docs
Phase: P8 · Packages: docker (compose.yaml, .env.example, README), .github/workflows (ci.yml, nightly.yml, if they reference it), tools/load-generator, tools/stack-health, tools/holdout-runner, docs (benchmarks, runbooks), README.md · Depends on: WP-849
Requirements: NFR-13, REQ-ARC-005; section 4 (local topology), section 17 (test layers); ADR-014; CR-131

## Goal
The local stack and CI run without an OpenSearch container. Local development needs less memory
(the container asks for a 512 MB heap). No tool or doc tells anyone to start, check or size
OpenSearch.

## Inputs
- `docker/compose.yaml`: the `opensearch` service and the `opensearch-data` volume.
- `docker/.env.example` (`SPUR_OPENSEARCH_PORT`) and `docker/README.md`.
- `.github/workflows/ci.yml`: compose pull, logs and service waits at lines 231, 237 and 411.
  Search the file for the service name and port 9200.
- The tools: `load-generator` (`stores.ts`, `cli.ts`, `commands.ts`, `seed-index`, and its
  OpenSearch URL label check), `stack-health`, and `holdout-runner` (its README and integration
  configs).
- `tools/*/vitest.int.config.ts` files that list OpenSearch in global setup.
- `README.md`, `docs/benchmarks/README.md`, `docs/runbooks/deploy.md`.
- `CR-131`'s stand-in table, which lists OpenSearch Service next to the `opensearch` container.

## Deliverables
1. Delete the `opensearch` service, its volume and port variable. Update `docker/README.md`.
2. CI: remove every OpenSearch wait, health check, port and log step. Compose pulls one image
   fewer.
3. Tools: remove the OpenSearch options, URL checks and docs.
   - stack-health reports the search table, as WP-847 already does for AWS.
   - The load generator seeds through the DynamoDB adapter only.
4. Docs: update `README.md`, `docs/benchmarks/README.md` and the holdout runner README.
   - In `docs/runbooks/g6-verification.md`, the search lines name the DynamoDB table and WP-851's
     check.
   - Add a short note to CR-131's stand-in table: "OpenSearch Service removed by ADR-014;
     DynamoDB search uses `dynamodb-local`". Do not rewrite the approved CR, only add the note.

## Acceptance criteria
- [ ] AC1 `docker compose -f docker/compose.yaml config` lists no `opensearch` service or volume.
  `pnpm dev` and the e2e journeys in CI pass without it (NFR-13, REQ-ARC-005).
- [ ] AC2 `grep -ril opensearch` over `docker/`, `.github/`, `tools/` and `docs/` finds only
  historical records: gate reports, past reviews, ADR-005 and the CR-131 note. The PR lists each
  remaining hit and why it stays.
- [ ] AC3 CI's full `pnpm verify` and the integration and e2e jobs pass on the PR.
- [ ] AC4 The workflow-check in `tools/repo-checks` passes.

## Test plan
- CI itself.
- A tools test that the load generator's CLI no longer accepts an OpenSearch URL.

## Out of scope
- Spec sections and ADRs (WP-850).
- Runtime code (WP-849).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
