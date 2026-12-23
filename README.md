# Spur EDI

Serverless EDI translator: receives, validates, translates and routes business documents between trading partners. Next.js and GraphQL in front, GraphQL on AWS Lambda behind, and the whole stack runs locally.

This repository is built in a software factory: agents work from the spec in `specs/` and the rules in `AGENTS.md`, one work package per pull request, and humans approve each phase gate.

- Spec index: [specs/SPEC.md](specs/SPEC.md)
- Agent rules: [AGENTS.md](AGENTS.md)
- Work package template: [specs/wp/TEMPLATE.md](specs/wp/TEMPLATE.md)

## How it works

This is a short orientation. The linked spec sections are the source of truth; if the two disagree, the spec wins. It describes the target design, and the pipeline itself (`packages/engine`, `apps/worker`, `apps/indexer`) is not in the repository yet.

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
| Console, API and CLI | `apps/web`, `apps/api`, `apps/cli`, `packages/graphql`, `packages/ui` |
| Shared vocabulary and interfaces | `packages/domain`, `packages/ports` |
| Receive and deliver | `packages/channels` |
| Parse and serialize | `packages/edi-core`, `packages/grammar`, `packages/grammar-packs` |
| Translate | `packages/mapping-sdk`, `packages/script-runtime` |
| Configuration | `packages/db`, `packages/config-compiler` |
| Tracking and search | `packages/tracking`, `packages/search` |
| Infrastructure adapters | `packages/adapters-aws`, `packages/adapters-local` |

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
| `pnpm test` | Vitest unit tests with V8 coverage in every workspace package (Turborepo) |
| `pnpm test:contract` | Contract checks in packages that define them (Turborepo) |
| `pnpm license:check` | Fails on any dependency, production or development, outside the license allowlist |
| `pnpm repo:check` | `package.json` rules, marker comments without a `WP-xxx` or `Q-xxx` id, and the wiring of `pnpm verify` and CI |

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

Exceptions need a reason per entry: licenses in `tools/repo-checks/license-exceptions.json`, osv findings in `tools/repo-checks/osv-exceptions.json`. Shared configuration lives in `packages/tsconfig` (TypeScript) and `packages/biome` (Biome and its GritQL plugin). Dependency updates come from Renovate (`renovate.json`).

Licensed under the [MIT License](LICENSE).
