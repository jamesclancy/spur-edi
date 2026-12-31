# 6. Monorepo layout and engineering conventions

One pnpm monorepo. Packages are small and single-purpose so that one work package usually touches one package. Arrows of dependency point inward: apps depend on engine, engine on core and ports, never the reverse.

```text
spur/
  apps/
    web/                  Next.js console
    api/                  Yoga server: lambda.ts and local.ts entry points, schema.graphql (emitted)
    worker/               job handlers: lambda entry per job queue, local.ts runs all + scheduler
    indexer/              tracking-change consumer: Streams entry and in-process entry
    cli/                  `spur` CLI: run routes, test mappings, push and pull config
    mcp/                  MCP server (P8): stdio and hosted streamable HTTP entry points, a client of the GraphQL API
  packages/
    domain/               ids, error codes, artifact state machine, Zod config schemas. No I/O.
    ports/                interfaces from section 4 in src/ (FROZEN after Phase 0); shared contract suites in contract/
    edi-core/             tree model, path engine, codecs per editype (parse and serialize)
    grammar/              grammar JSON Schema (FROZEN), types, loader, overlay resolver, validator
    grammar-packs/        generated EDIFACT directories and sample grammars, with manifests
    edifact-directory/    UN/EDIFACT directory parsing and grammar generation, no I/O; used by tools/edifact-importer and the console import (P9)
    mapping-sdk/          public SDK types index.d.ts (FROZEN) and the in-sandbox runtime
    script-runtime/       compiler (esbuild), QuickJS host, limits, host bridge
    engine/               jobs, routing, rule resolver, envelopes, merge, acks, runs, chunking
    channels/             channel adapters and their settings schemas
    db/                   configuration database: Drizzle schema (FROZEN), migrations, repositories, RLS
    config-compiler/      builds per-tenant config snapshots from the configuration database
    tracking/             tracking key design src/keys.ts (FROZEN), item codecs, write budgets
    search/               OpenSearch index templates, indexer, tenant-scoped query builder
    graphql/              Pothos builder, types, resolvers, auth scopes
    adapters-aws/         S3, SQS, DynamoDB, OpenSearch, EventBridge Scheduler, Secrets Manager, SES, Cognito; endpoint overrides point S3, SQS and DynamoDB at the local containers
    adapters-local/       folder blob store, memory queue, memory tracking and search, node-cron, env secrets (no AWS SDK)
    mapping-graph/        mapping script to graph parser and printer for the visual view (P8); used by apps/web only, no I/O
    ui/                   shared React components and design tokens
    starter-kit/          sample partners, channels, routes, grammars and mappings as an importable config bundle (P9)
    test-fixtures/        sample payloads, golden trees and outputs
    tsconfig/ biome/      shared configs
  infra/cdk/              stacks: network, data, tracking, search, api, workers, inbound, web, auth, observability
  tools/
    edifact-importer/     builds grammar packs from UNECE directory files
    partner-simulator/    digital twin trading partners
    holdout-runner/       runs holdout scenarios against local or AWS
    load-generator/       synthetic partners and files at target volume
    docs-site/            builds the user guide in docs/guide/ to a static site, generates its reference pages (P9)
  docs/guide/             user guide in Markdown (P9); docs/runbooks/ and others serve operators
  docker/compose.yaml
  specs/                  SPEC.md (sections), adr/, wp/, cr/, questions/
  AGENTS.md               rules for agents (section 19)
  LICENSE                 MIT license text
```

## Conventions

- REQ-CON-001 TypeScript `strict`, `noUncheckedIndexedAccess`, ESM, Node 24 target. `any` needs a comment saying why.
- REQ-CON-002 Package boundaries are enforced by a lint rule: `domain`, `edi-core`, `grammar` and `mapping-sdk` import nothing with I/O.
- REQ-CON-003 Every external input is parsed with Zod at the boundary: GraphQL input, channel settings, grammar files, job messages.
- REQ-CON-004 Errors are typed `SpurError` with a code from `packages/domain/errors.ts` and a safe message. No bare `throw new Error` in engine code.
- REQ-CON-005 Quantities and amounts use `Decimal`. Native number arithmetic on EDI values is a lint error in `edi-core` and `engine`, enforced by a type-aware check on branded EDI value types chosen by Gate G1.
- REQ-CON-006 Time comes from the `Clock` port; `Date.now()` is banned outside adapters.
- REQ-CON-007 Ids are UUIDv7 for stored rows; derived child artifacts use UUIDv5 of parent id, stage and index, so re-runs produce the same ids.
- REQ-CON-008 Logs are structured JSON with `tenantId`, `runId`, `artifactId`, `stage`, `traceId`. Never log payload content or secrets.
- REQ-CON-009 Commits follow Conventional Commits and are authored by the human running the factory, never by an AI identity (section 19); one work package per PR; ADRs in `specs/adr/NNN-title.md`.
- REQ-CON-010 Root scripts: `pnpm dev`, `pnpm dev:lite`, `pnpm verify` (typecheck, lint, unit, contract, license), `pnpm test:int`, `pnpm test:e2e`, `pnpm golden:update`.
