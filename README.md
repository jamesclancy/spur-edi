# Spur EDI

Serverless EDI translator: receives, validates, translates and routes business documents between trading partners. Next.js and GraphQL in front, GraphQL on AWS Lambda behind, and the whole stack runs locally.

This repository is built in a software factory: agents work from the spec in `specs/` and the rules in `AGENTS.md`, one work package per pull request, and humans approve each phase gate.

- Spec index: [specs/SPEC.md](specs/SPEC.md)
- Agent rules: [AGENTS.md](AGENTS.md)
- Work package template: [specs/wp/TEMPLATE.md](specs/wp/TEMPLATE.md)

## Use Spur

The user guide in `docs/guide/` is for the people who set up and run Spur: integration developers, onboarding specialists, tenant admins and self-hosters. Start with:

- [Concepts](docs/guide/concepts.md): tenants and roles, partners, channels, routes, grammars, mappings, translation rules, artifacts, runs and traces.
- [A first route in 15 minutes](docs/guide/getting-started.md): a tutorial on the local stack, from a dropped CSV file to the delivered JSON and its trace.
- [The whole guide](docs/guide/index.md), with the generated settings and error reference.

`pnpm docs:build` builds the guide into a static site in `tools/docs-site/dist` and checks every link. The operator runbooks are in `docs/runbooks/`.

## How it works

This is a short orientation for contributors. The linked spec sections are the source of truth; if the two disagree, the spec wins.

### Dataflow

```mermaid
flowchart LR
  P1["Trading partner"] --> R["Receive"]
  R --> PA["Parse"] --> T["Translate"] --> E["Envelope"] --> D["Deliver"]
  D --> P2["Trading partner"]
  P2 -.->|acknowledgement| R
  CFG["Configuration snapshot"] -.-> PA
  CFG -.-> T
  CFG -.-> E
```

1. **Receive**: a channel (SFTP, HTTP, email, AS2 and others) accepts or polls a file. Its bytes are stored before anything else happens.
2. **Parse**: a grammar turns the file into one tree per document, validates it and identifies the partners.
3. **Translate**: a translation rule picks a mapping, a TypeScript script that runs in a sandbox and turns the input tree into output trees. Passthrough routes skip this stage.
4. **Envelope**: the route picks an outbound leg, then output is serialized, numbered and wrapped, one document per file or merged into batches.
5. **Deliver**: the outbound channel sends the file, retrying on failure.
6. **Acknowledge**: acknowledgements that partners send back arrive as inbound files and are matched to what was sent; overdue ones are flagged.

Stages write new artifacts and never change stored payloads, so jobs are safe to repeat and every output can be traced to its source. Details: [processing pipeline](specs/sections/08-processing-pipeline.md).

### Core models

| Model | What it is |
| --- | --- |
| Tenant | An isolated workspace; every other model belongs to one, except shared grammars |
| Partner | A trading partner and its identifiers per standard |
| Channel | An endpoint that receives or sends files |
| Route | Connects inbound channels to outbound channels, with processing options |
| Grammar | The versioned structure of one message type in one format |
| Mapping | A versioned script from one message type to another |
| Translation rule | Chooses the mapping by message type and partners |
| Artifact | A tracked file or document, with a stage, a status and links to its parents |
| Run | One execution of the engine for one trigger, such as a schedule, an upload or a retry |

People edit configuration (everything above except artifacts and runs), and the pipeline produces artifacts and runs. Each kind of data has its own store:

| Store | Holds |
| --- | --- |
| PostgreSQL | Configuration |
| DynamoDB | Artifacts, lineage, runs and counters |
| S3 | Payload bytes and compiled configuration snapshots |
| OpenSearch | A searchable copy of artifacts for console lists and dashboards |

Workers read configuration only from the compiled snapshot, never from PostgreSQL. Details: [data model](specs/sections/07-data-model.md), [glossary](specs/sections/03-glossary.md).

### Where the code lives

| Area | Packages |
| --- | --- |
| Console, API and CLI | `apps/web`, `apps/api`, `apps/cli`, `packages/graphql`, `packages/ui`, `packages/form-schemas` |
| MCP server | `apps/mcp` |
| Pipeline engine and workers | `packages/engine`, `apps/worker`, `apps/indexer` |
| Shared vocabulary and interfaces | `packages/domain`, `packages/ports` |
| Receive and deliver | `packages/channels` |
| Parse and serialize | `packages/edi-core`, `packages/grammar`, `packages/grammar-packs`, `packages/edifact-directory` |
| Translate | `packages/mapping-sdk`, `packages/script-runtime`, `packages/mapping-graph` |
| Configuration | `packages/db`, `packages/config-compiler` |
| Tracking and search | `packages/tracking`, `packages/search` |
| Infrastructure adapters | `packages/adapters-aws`, `packages/adapters-local` |
| Tests and tools | `packages/test-fixtures`, `tools/` (repository checks, the docs site, the partner simulator, benchmarks) |

Domain and engine code depend only on `packages/ports`, so the same code runs on AWS and locally with different adapters. Details: [architecture](specs/sections/04-architecture.md), [monorepo layout](specs/sections/06-monorepo-layout-and-engineering-conventions.md).

## Working in the repository

Requirements: Node.js 24 (see `.node-version`) and Corepack, which provides the pnpm version pinned in `package.json`.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm verify
```

Root scripts:

| Script | What it does |
| --- | --- |
| `pnpm verify` | The full check CI runs: `turbo run typecheck lint test test:contract build`, then `license:check` and `repo:check` |
| `pnpm verify:affected` | The same checks, limited to packages changed since `origin/main` and those that depend on them; run it before opening a PR |
| `pnpm test:int:affected` | Integration tests (Docker) for the same affected packages |
| `pnpm typecheck` | `tsc` in every workspace package (Turborepo) |
| `pnpm lint` | Biome over the whole repository: formatting, lint rules, package boundaries, the `Date.now()` ban |
| `pnpm format` | Biome formatter, writing changes |
| `pnpm test` | Vitest unit tests with V8 coverage in every workspace package (Turborepo); `SPUR_COVERAGE=0` skips coverage and `SPUR_TEST_WORKERS=<n>` caps Vitest workers for a lighter local run (CI sets neither) |
| `pnpm test:contract` | Contract checks in packages that define them (Turborepo) |
| `pnpm license:check` | Fails on any dependency, production or development, outside the license allowlist |
| `pnpm repo:check` | `package.json` rules, marker comments without a `WP-xxx` or `Q-xxx` id, and the wiring of `pnpm verify` and CI |
| `pnpm dev` | The whole flow on the laptop: Docker Compose stack, migrations, seed and demo route, then API, worker and web console (see below) |
| `pnpm dev:lite` | The same with PostgreSQL only: memory tracking, search and queue, and a folder as blob store |

### Running Spur locally

`pnpm dev` needs Docker. It starts the Compose stack (`pnpm stack:up`), waits for it (`pnpm stack:health`), builds the packages, migrates and seeds PostgreSQL, seeds the demo route, then runs three processes until Ctrl+C, their output prefixed `[api]`, `[worker]` and `[web]`:

| Process | Where | What |
| --- | --- | --- |
| web | http://localhost:3000 | The console; sign in through the mock OIDC server (http://localhost:8080) as one of the seeded users |
| api | http://localhost:4000/graphql | GraphQL, `/healthz`, `/readyz` and `POST /inbound/{tenant}/{channel}` |
| worker | | Every job queue, the node-cron scheduler and the event sources (folder watches, S3 inbox). At start it registers a poll schedule for each inbound channel with a cron; a cron change made in the console takes effect within about five seconds (`SPUR_SCHEDULE_SYNC_MS`), and a schedule whose time passes while the worker is stopped is not caught up later. A new or changed folder watch or S3 inbox still needs a worker restart. It serves the seeded tenants; name others in `SPUR_WORKER_TENANTS` |

Under `pnpm dev` the processes use `SPUR_RUNTIME=local`: DynamoDB Local (port 8000), the S3 server (7070), ElasticMQ (9324) and OpenSearch (9200), with PostgreSQL on 5432. Ports and credentials come from `docker/.env.example`, overridden by `docker/.env` and the shell. Tracking changes reach the search index in the same process.

`pnpm dev:lite` starts only the `postgres` service and runs with `SPUR_RUNTIME=memory`: memory tracking, search and queue and the folder `.data/blobs` as blob store. Each process then has its own memory, so the worker compiles its configuration from PostgreSQL when it starts (restart it after a configuration change), and the console does not see what the worker processed (Q-280). The mock OIDC server does not run under `pnpm dev:lite`, so signing in to the console does not work there.

The demo route (tenant `acme`, route `DEMO-ORDERS`) translates an EDIFACT ORDERS D96A into the JSON order of the section 10 example mapping:

| Folder | What |
| --- | --- |
| `.data/demo/inbound` | Watched by the worker (channel `demo-in`); a file is received once it stops changing, then deleted |
| `.data/demo/outbound` | Where the JSON order is written (channel `demo-out`, merge `none`) |
| `.data/demo/samples/orders.edi` | A sample order from RetailCo to Acme |

```sh
cp .data/demo/samples/orders.edi .data/demo/inbound/
ls .data/demo/outbound
```

`spur run` starts a manual run against the `pnpm dev` stack and, with `--wait`, prints the run's counts. It exits 0 when the run ends `ok`, 1 when it ends in `error`, 2 for usage errors:

```sh
pnpm --filter @spur/cli exec spur run --file "$PWD/.data/demo/samples/orders.edi" --channel demo-in --wait
pnpm --filter @spur/cli exec spur run DEMO-ORDERS --tenant acme
```

A route run polls the route's inbound channels, as **Run route now** on the console's Runs screen does. To build a route of your own in the console, follow [A first route in 15 minutes](docs/guide/getting-started.md).

`spur config` promotes configuration between environments through the GraphQL API (section 16, "Operations"). It takes an admin API key from `SPUR_API_KEY`, never from a flag, and the API from `--api` or `SPUR_API_URL`, which must be https unless the host is localhost. Pull a bundle from one environment, preview its diff against the next, then apply it with the diff hash you reviewed:

```sh
export SPUR_API_KEY=...   # from a secret manager, not typed into shell history
pnpm --filter @spur/cli exec spur config pull --api https://api.test.example --all --out config.zip
pnpm --filter @spur/cli exec spur config diff --api https://api.staging.example config.zip
pnpm --filter @spur/cli exec spur config push --api https://api.staging.example config.zip --expect-hash <hash>
```

`pull` refuses to overwrite an existing `--out` file unless you pass `--force`, and it writes the file only after the download passes the bundle checks and the 64 MiB bundle size limit. `push` prints the diff again and applies nothing when the target's hash differs from `--expect-hash`. `--yes` applies the printed diff without a hash. `push` then waits for the import run and exits 0 when it ends `ok`; with `--no-wait` it prints the run id and exits. The CLI sends its operations as persisted documents (hash only), so the API must load `apps/cli/persisted-documents.json` in `SPUR_PERSISTED_DOCUMENTS`. The deployed API does. Against `pnpm dev:api`, set it yourself. After you change an operation in `apps/cli/src/config/documents.ts`, run `pnpm --filter @spur/cli codegen` and then `pnpm --filter @spur/cli manifest:update`.

The worker's concurrency per queue is set by `SPUR_WORKER_INGEST_CONCURRENCY`, `SPUR_WORKER_PROCESS_CONCURRENCY` (default 2: each mapping session takes about 80 MB), `SPUR_WORKER_FLUSH_CONCURRENCY` and `SPUR_WORKER_DELIVER_CONCURRENCY`. Ctrl+C stops the worker after the jobs in flight.

Gates (spec section 17) and where they run:

| Gate | Local | CI (`.github/workflows/ci.yml`) |
| --- | --- | --- |
| 1 Typecheck and lint | `pnpm verify` | `verify (rest)` job |
| 2, 3 Unit tests and coverage thresholds | `pnpm verify` | `verify (codecs)` and `verify (rest)` jobs |
| 4 Contract checks | `pnpm verify` | `verify (rest)` job |
| 5 License allowlist: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, CC0-1.0, Unlicense, MPL-2.0 | `pnpm license:check` | `verify (rest)` job |
| 6 osv-scanner: no high or critical findings without a recorded exception | | `osv-scanner` job |
| 7 Commit checks: commitlint on every commit and the PR title, no AI or bot attribution | | `commit checks` job |
| 9 Marker comments name a work package or question id | `pnpm repo:check` | `verify (rest)` job |

Exceptions need a reason per entry: licenses in `tools/repo-checks/license-exceptions.json`, osv findings in `tools/repo-checks/osv-exceptions.json`. Shared configuration lives in `packages/tsconfig` (TypeScript) and `packages/biome` (Biome and its GritQL plugin). Dependency updates come from Dependabot (`.github/dependabot.yml`), which waits 7 days after a release before proposing it (CR-045). Its PRs are not work packages: the spec owner reviews and merges them.

Licensed under the [MIT License](LICENSE).
