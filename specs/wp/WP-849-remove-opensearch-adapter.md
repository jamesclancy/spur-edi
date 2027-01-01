# WP-849: Remove the OpenSearch adapter, query builder and dependency
Phase: P8 · Packages: packages/search (OpenSearch modules), packages/adapters-aws (OpenSearch adapter, transport, bootstrap, tests), apps/indexer, apps/worker (migrate), apps/api (test setup), pnpm-workspace.yaml and lockfile · Depends on: WP-848
Requirements: REQ-ARC-001, REQ-ARC-003; ADR-011 (dependency list), ADR-014; AGENTS.md (license gate)

## Goal
No runtime code can talk to OpenSearch. `SPUR_SEARCH_BACKEND` accepts only `dynamodb`; the
memory adapter stays for unit tests and `pnpm dev:lite`. `@opensearch-project/opensearch` is gone
from the workspace. Most of this package is deletion.

## Inputs
- WP-847 (config switch) and WP-848 (the domain removed in AWS).
- Files to delete or trim, found with `grep -ril opensearch`:
  - `packages/search/src/{bulk,query-builder,response,template,index-name}.ts` and their tests;
  - `packages/adapters-aws/src/search-opensearch.ts` and its tests
    (`search-opensearch*.test.ts`, the OpenSearch part of `indexer.int.test.ts`,
    `aws/contracts.aws.test.ts`), plus its exports in `index.ts` and `aws-adapters.ts`;
  - the SigV4 transport, if only OpenSearch uses it;
  - `apps/indexer/src/search.ts`;
  - the bootstrap code and `INDEX_TEMPLATE_NAME` and `ISM_POLICY_ID` imports in
    `apps/worker/src/lambda/migrate.ts`;
  - the test global setups in `apps/api`, `apps/worker` and `packages/adapters-aws`.
- `packages/search/src/cursor.ts`, `filter.ts`, `indexer.ts`, `in-process.ts` and `to-doc.ts`
  stay, because the DynamoDB adapter and the indexer use them.

## Deliverables
1. Delete the modules and tests listed above, and drop their exports from
   `packages/search/src/index.ts`.
2. `SPUR_SEARCH_BACKEND` schema: only `dynamodb`. Any other value, or a set
   `SPUR_OPENSEARCH_URL`, is `CONFIG_INVALID` with a message saying OpenSearch was removed
   (ADR-014).
3. Migrate's result keeps `search: { backend: 'dynamodb' }`, so `deploy.yml` still works.
4. Remove `@opensearch-project/opensearch` from `packages/adapters-aws/package.json`, the
   `pnpm-workspace.yaml` catalog and the lockfile. Update ADR-011's consequence line and the
   license gate's allowlist, if it lists the package.
5. Update the `packages/search/package.json` description: "DynamoDB search table, indexer,
   tenant-scoped planner and stats counters (ADR-014)".

## Acceptance criteria
- [ ] AC1 `grep -ril opensearch` over `packages/` and `apps/` (source, tests and package files)
  finds nothing except a comment in the frozen `packages/ports/src/search.ts`, which WP-850
  records as stale.
- [ ] AC2 The `SearchIndex` contract suite still runs against the memory adapter and the
  DynamoDB adapter, and both pass (REQ-ARC-003).
- [ ] AC3 `SPUR_SEARCH_BACKEND=opensearch` and a set `SPUR_OPENSEARCH_URL` are refused at start
  with `CONFIG_INVALID` naming the variable.
- [ ] AC4 The lockfile no longer resolves `@opensearch-project/opensearch`. The license and OSV
  gates pass.
- [ ] AC5 `pnpm verify` passes. Builds, typecheck and the import rule (REQ-ARC-001) are
  unchanged.

## Test plan
- Existing suites, minus the deleted ones.
- Env schema tests for AC3.

## Out of scope
- Compose, CI, tools and documentation (WP-849b).
- Spec text (WP-850).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file. Deleted lines count toward the P8 size waiver; if the PR goes past about 2,200 changed lines, split the tests' deletion into a second commit in the same PR and say so in the description.
