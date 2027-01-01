# WP-848: CDK search table, grants and alarms; remove the OpenSearch domain
Phase: P8 · Packages: infra/cdk (config schema and environments, search stack, workers, API, migrate and observability stacks, cost report, tests), docs/runbooks · Depends on: WP-847
Requirements: REQ-SEC-011 (least privilege), REQ-SRCH-001, NFR-05, NFR-10, NFR-12; section 16 (alarms, runbook per alarm); ADR-008, ADR-014; Q-1241 (open, provisional)

## Goal
Every environment deploys a `spur-<env>-search` DynamoDB table and no OpenSearch domain.
- The indexer may write the table.
- The API may only read it.
- Migrate has no search permission.
- Alarms watch the table instead of cluster health.

After this deploys, nothing in AWS runs all the time for search.

## Inputs
- `infra/cdk/src/stacks/search-stack.ts`: the domain, resource policy, `grantReadWrite`,
  `grantSearch`, `SEARCH_*` action lists and outputs.
- `infra/cdk/src/config/schema.ts`, with its `search` block and validation at lines 277 to 291
  and 765 to 793, and `test.ts`, `staging.ts`, `prod.ts`.
- `workers-stack.ts`: the indexer's grant and the `SPUR_OPENSEARCH_URL` env at line 283.
- `api-stack.ts`, `migrate-stack.ts`, `observability-stack.ts` (the cluster-health alarm),
  `cost-report.ts`, `app.ts`.
- `packages/search/src/dynamo/table.ts` (`SEARCH_TABLE`, WP-845).
- `infra/cdk/test/search.test.ts`, `observability.test.ts`, `iam-audit.test.ts`,
  `runbooks.test.ts`.

## Deliverables
1. Config: replace the OpenSearch `search` block with the following:

   ```
   search: {
     tableClass: 'STANDARD' | 'STANDARD_INFREQUENT_ACCESS',
     pointInTimeRecovery: boolean,
     retentionDays: int 30..3650,
   }
   ```

   - Remove the zone-awareness and master-node validation.
   - test sets `STANDARD` and `pointInTimeRecovery: false`.
   - staging sets `STANDARD` and `false`.
   - prod sets `STANDARD` and `true`, as the conservative reading of NFR-12 for a table that can be
     rebuilt.
   - `retentionDays` is 400 everywhere.
   - Mark table class `// SPEC-Q-1241`.
2. `SearchStack` becomes a DynamoDB table built from `SEARCH_TABLE`:
   - on-demand, encrypted with the environment's KMS key, TTL on, PITR and table class from
     config, removal policy by `removalPolicyOf(config)`;
   - `CfnOutput` of the table name and ARN.

   It offers two grants, resource-scoped to the table and its `index/*`:
   - `grantIndexerWrite(role)`: `dynamodb:GetItem`, `BatchGetItem`, `BatchWriteItem`,
     `UpdateItem`, `PutItem`, `ConditionCheckItem`, `Query`, plus `kms` use.
   - `grantSearchRead(role)`: `dynamodb:GetItem`, `BatchGetItem`, `Query`, plus `kms:Decrypt`.

   No `Scan` is granted, no `DeleteItem`, and no table-wide wildcard. `TransactWriteItems` needs
   no action of its own: the item actions cover it.
3. Environment and grants:
   - The indexer gets `SPUR_SEARCH_BACKEND=dynamodb`, `SPUR_SEARCH_TABLE`,
     `SPUR_SEARCH_RETENTION_DAYS` (from `search.retentionDays`, read by the adapter's TTL, WP-845)
     and the write grant.
   - The API, and every API-side function that builds the adapter set, gets the same env and the
     read grant.
   - Migrate loses every `es:*` permission and `SPUR_OPENSEARCH_URL`.
   - Remove `SPUR_OPENSEARCH_URL` everywhere.
4. Remove:
   - the OpenSearch `Domain`, its access policy, the `SEARCH_HTTP_ACTIONS`,
     `SEARCH_READ_ACTIONS`, `SEARCH_BOOTSTRAP_*` exports and the `es:*` statements;
   - the `aws-opensearchservice` import;
   - the domain's entries in `cost-report.ts`;
   - any security group rule or comment that exists only for the domain.

   The domain is public and IAM-signed, so check `network-stack.ts` and `api-stack.ts` and record
   the result in the PR.
5. Observability:
   - Remove the "OpenSearch cluster health not green" alarm and
     `docs/runbooks/opensearch-cluster-health.md`.
   - Extend the DynamoDB throttling alarm to the search table and each of its GSIs (read and
     write throttle events).
   - Add an alarm on `SearchReadBudgetExhausted` above a configured rate, with a runbook
     `docs/runbooks/search-read-budget.md`.
   - Keep the stream iterator age and `IndexLagSeconds` alarms.
   - Update `docs/runbooks/README.md`, `indexer-iterator-age.md` ("reindex" now means the
     rebuild follow-up) and `dynamodb-throttling.md`.
6. `infra/cdk/README.md` describes the search table and its grants.

## Acceptance criteria
- [ ] AC1 Synthesized templates for test, staging and prod contain no
  `AWS::OpenSearchService::Domain` and no `es:` action in any policy. They contain one
  `AWS::DynamoDB::Table` named `spur-<env>-search` with the six GSIs, TTL, KMS encryption,
  on-demand billing, and PITR and table class from config (assertion tests).
- [ ] AC2 The indexer role can write the search table and its indexes only. The API role can
  only `GetItem`, `BatchGetItem` and `Query` them. Neither has `Scan` or `DeleteItem`. Migrate
  has no search-table permission. This is checked in `iam-audit.test.ts` (REQ-SEC-011).
- [ ] AC3 No function has `SPUR_OPENSEARCH_URL`. The indexer and API have
  `SPUR_SEARCH_BACKEND=dynamodb` and the table name (assertion test).
- [ ] AC4 Throttling alarms exist for the search table and each GSI, and the read-budget alarm
  exists. The cluster-health alarm is gone. Every alarm has a runbook, and
  `runbooks.test.ts` passes (section 16).
- [ ] AC5 The config schema rejects the old OpenSearch keys with a clear message and accepts the
  new block. `config.test.ts` covers every environment.
- [ ] AC6 `cdk diff` against the current test template, in the PR description, shows the domain
  removed and the table added, with no other unexplained change.

## Test plan
- CDK assertion tests (`infra/cdk/test/search.test.ts` rewritten, plus `observability.test.ts`,
  `iam-audit.test.ts` and `config.test.ts`).
- No AWS deploy is required in this package: G6 is deferred (CR-131). The first deploy to test
  follows the usual pipeline.

## Out of scope
- Application code (WP-847).
- Deleting the OpenSearch adapter or Compose service (WP-849, WP-849b).
- The rebuild tool (follow-up).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
