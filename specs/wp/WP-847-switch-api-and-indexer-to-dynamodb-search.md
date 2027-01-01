# WP-847: Switch the API, indexer and local stack to DynamoDB search behind config
Phase: P8 · Packages: packages/adapters-aws (adapter set, local stack), packages/adapters-local (local adapter set), apps/api (wiring, config), apps/indexer (search factory), apps/worker (migrate result, local dev env), tools/load-generator (stores), tools/stack-health, tools/holdout-runner · Depends on: WP-845b, WP-846
Requirements: REQ-ARC-002, REQ-ARC-003, REQ-ARC-005, REQ-API-011, REQ-SRCH-001, NFR-05, NFR-13; section 4 (local topology); ADR-014

## Goal
One setting, `SPUR_SEARCH_BACKEND=dynamodb|opensearch`, chooses the search adapter for every
process that builds one. `dynamodb` is the default:
- In AWS the API and the indexer use `DynamoSearchIndex` on `SPUR_SEARCH_TABLE`.
- `pnpm dev` and the integration tests use it on `dynamodb-local`.
- `pnpm dev:lite` keeps the memory adapter.

OpenSearch remains only as the non-default value until WP-849 removes it, so this step can be
rolled back by config.

## Inputs
- WP-845, WP-845b and WP-846: the complete adapter.
- `apps/api/src/config.ts`, `wiring.ts`, `lambda.ts`.
- `apps/indexer/src/search.ts` and `lambda.ts`.
- `apps/worker/src/lambda/migrate.ts`: it bootstraps the OpenSearch template and ISM policy and
  returns `search` in its result, which `deploy.yml` prints with
  `jq -c '{applied, search}'`.
- `apps/worker/src/local/dev-env.ts`, `packages/adapters-aws/src/aws-adapters.ts`,
  `local-stack.ts`, `packages/adapters-local/src/create-adapters.ts`.
- `tools/load-generator/src/stores.ts`, `tools/stack-health/src/{stack,config}.ts`,
  `tools/holdout-runner` local worker.

## Deliverables
1. Env schema, the same in every entry point, validated with Zod:
   - `SPUR_SEARCH_BACKEND` is optional, with default `dynamodb`.
   - `SPUR_SEARCH_TABLE` is required for `dynamodb` under `aws`. Locally it defaults to
     `spur-local-search`.
   - `SPUR_OPENSEARCH_URL` is required only for `opensearch`.
   - Problems name the variable, never its value, as today.
2. The AWS adapter set builds `DynamoSearchIndex` with the existing DynamoDB client options:
   region, endpoint override for local, and the retry settings the tracking store uses.
3. The indexer's `indexerSearch(env)` returns the chosen adapter. `indexChanges` and the
   in-process indexer are unchanged.
4. Migrate:
   - With `dynamodb`, it skips the OpenSearch bootstrap and returns
     `search: { backend: 'dynamodb' }`. With `opensearch`, the result is unchanged.
   - `deploy.yml`'s jq line keeps working without an edit. A test proves the result's shape.
5. Local stack and `pnpm dev`:
   - `local-stack.ts` creates the search table (WP-845).
   - `dev-env.ts` sets `SPUR_SEARCH_BACKEND=dynamodb` and the table name.
   - The `opensearch` Compose service is no longer started by `pnpm dev`, and no longer waited
     for. The service stays defined until WP-849b.
6. The load generator, stack-health and holdout runner choose the adapter by the same setting.
   - stack-health checks that the search table exists and is `ACTIVE`, instead of the domain's
     health.
   - The load generator's `seed-index` writes through the port as today.
7. Backfill note in the PR description and in `docs/runbooks/deploy.md`:
   - No backfill or migration of data is needed: there is no production (ADR-014).
   - Test and staging start with an empty search table, and lists fill from new traffic.
   - Switching back to `opensearch` (until WP-849) needs the old domain, which WP-848 removes.

## Acceptance criteria
- [ ] AC1 With no search variables set locally, the API, worker and indexer build
  `DynamoSearchIndex` against `dynamodb-local`. With `SPUR_SEARCH_BACKEND=opensearch`, they build
  the OpenSearch adapter as before. Unit tests cover each entry point's factory (REQ-ARC-002).
- [ ] AC2 Under `SPUR_RUNTIME=aws`, a missing `SPUR_SEARCH_TABLE` with `dynamodb`, or a missing
  or non-https `SPUR_OPENSEARCH_URL` with `opensearch`, fails at start with `CONFIG_INVALID`
  naming only the variable.
- [ ] AC3 End to end on the compose stack, with no OpenSearch container running, a file
  submitted through `submitInbound` appears in the `artifacts` list and in `stats` within 5
  seconds (REQ-SRCH-001, NFR-05), and `IndexLagSeconds` is emitted. This extends
  `apps/api/test/monitoring.int.test.ts`.
- [ ] AC4 The API's monitoring and cross-scope integration tests pass with the DynamoDB backend
  (REQ-API-011, REQ-SEC-015).
- [ ] AC5 With `dynamodb`, migrate's result has `search.backend === 'dynamodb'` and it makes no
  OpenSearch call (a recording transport proves it). The deploy workflow's jq expression
  evaluates without error on it.
- [ ] AC6 `pnpm dev` starts without the `opensearch` service. The NFR-13 timed setup check
  still passes.
- [ ] AC7 The holdout runner's local worker and the load generator's queries run against the
  DynamoDB backend in their existing integration tests.

## Test plan
- Unit tests for each env schema and factory.
- Integration tests on the compose stack, as in the existing `*.int.test.ts` files.

## Out of scope
- CDK changes (WP-848).
- Deleting OpenSearch code, the Compose service or the dependency (WP-849, WP-849b).
- Any data backfill (none needed).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
