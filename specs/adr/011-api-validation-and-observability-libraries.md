# ADR-011: API, validation and observability libraries

Status: Accepted (Gate G0, 2026-12-21)
Date: 2026-12-21
Deciders: spec owner (gatekeeper), Gate G0
Spec refs: section 5 rows GraphQL server, Schema, Validation, EDI codecs, Channel clients, Observability; Q-007; Q-012; section 16 observability; section 17 PR gate 5; Q-050; Q-069

## Context
- Section 13: one GraphQL API serves the UI and CLI, runs on Lambda and as a local Node server with the same Yoga instance (section 4), and commits its emitted SDL.
- AGENTS.md: validate every external input with Zod at the boundary; no new runtime dependency unless a work package or ADR allows it, and it must pass the license gate.
- Section 16: JSON logs through Powertools Logger, EMF metrics in namespace `Spur`, OpenTelemetry traces with `traceparent` in every job message.
- Section 11: channels need SFTP, FTP(S), SMTP, IMAP and HTTP clients.
- Q-007 and Q-012 allowed P0 dependencies that section 5 does not name, and asked this ADR to record them.
- Q-050 (P4) and Q-069 (P5) allowed further dependencies that section 5 does not name, and asked this ADR to record them.

## Decision
The section 5 choices:

| Area | Choice | Version policy |
| --- | --- | --- |
| GraphQL server | GraphQL Yoga 5 ([Yoga docs](https://www.the-guild.dev/graphql/yoga-server/docs/integrations/integration-with-aws-lambda)) | Latest 5.x |
| Schema | Pothos, code-first, plugins: relay, scope-auth, zod, dataloader ([Pothos](https://pothos-graphql.dev/)); SDL emitted and committed | Latest |
| Validation | Zod 4 | Latest |
| EDI codecs | In-house TypeScript behind the `EditypeCodec` interface; iconv-lite, saxes, decimal.js | Latest |
| Channel clients | ssh2-sftp-client, basic-ftp, nodemailer, imapflow, undici | Latest |
| Observability | Powertools for AWS Lambda (TypeScript), OpenTelemetry via ADOT | Latest |

Dependencies allowed in P0 work packages, each subject to the section 17 license gate:

| Package | Allowed in | Source |
| --- | --- | --- |
| `ajv` (MIT) | `packages/grammar`, JSON Schema validation of grammars (REQ-GRM-001) | Q-007 |
| `yaml` (ISC) | `packages/grammar`, YAML grammar documents | Q-007 |
| `@opensearch-project/opensearch` (Apache-2.0) | `packages/adapters-aws`, the OpenSearch adapter | Q-012 |
| `uuid` | Deterministic UUIDv5 ids for derived artifacts (AGENTS.md) | WP-009 deliverables |
| `node-cron` | Local scheduler inside the worker process (section 4) | WP-009 deliverables |

Dependencies allowed in P4 work packages, each subject to the section 17 license gate:

| Package | Allowed in | Source |
| --- | --- | --- |
| `mailparser` (MIT) | `packages/channels`, decoding mail messages and attachments for the mail channels (WP-406); no in-house MIME decoder | Q-050 |
| `@aws-sdk/client-s3` (Apache-2.0) | `packages/adapters-aws` only, the S3 channel client behind an interface in `packages/channels` (WP-402) | Q-050 |
| `@aws-sdk/client-transfer` (Apache-2.0) | `packages/adapters-aws` only, the Transfer Family AS2 transport behind an interface in `packages/channels` (WP-407) | Q-050 |

Dependencies allowed in P5 work packages, each subject to the section 17 license gate:

| Package | Allowed in | Source |
| --- | --- | --- |
| `jose` (MIT) | `apps/api`, OIDC JWT verification against a JWKS (WP-501) | Q-069 |
| `@graphql-yoga/plugin-persisted-operations` (MIT) | `apps/api`, persisted operations in Yoga (WP-501) | Q-069 |
| `iron-session` (MIT) | `apps/web`, encrypted session cookie (WP-506) | Q-069 |
| `cmdk` (MIT) | `apps/web` and `packages/ui`, command palette (WP-507) | Q-069 |
| `monaco-yaml` (MIT), with `yaml` (ISC) | `apps/web` and `packages/ui`, YAML schema validation in Monaco (WP-510) | Q-069 |
| `@monaco-editor/react` (MIT) | `apps/web` and `packages/ui`, Monaco in React (WP-510, WP-511) | Q-069 |
| `@axe-core/playwright` (MPL-2.0, used unmodified) | `apps/web` end-to-end tests, accessibility checks (WP-506, WP-512) | Q-069 |
| `@axe-core/playwright` (MPL-2.0, used unmodified) and `@playwright/test` or `playwright` (Apache-2.0) | `tools/holdout-runner`, console journeys and accessibility audits of holdout format 2 (WP-314m) | CR-037 |
| `fflate` (MIT) | `packages/graphql`, bundle `.zip` archives (WP-505) | Q-069 |

`graphql-depth-limit` is not allowed: the GraphQL depth and cost rule is in-house, since Q-075 defines its own cost model (Q-069). The packages that sections 5 and 14 and ADR-009 name by product, with their official companion packages, are allowed in the P5 packages that use them (Q-069).

Dependencies allowed in P6 work packages, each subject to the section 17 license gate:

| Package | Allowed in | Source |
| --- | --- | --- |
| `@opennextjs/aws` (MIT), build time only | `apps/web` dev dependency, the OpenNext AWS build of the console (`build:aws`); the CDK construct that deploys its output is in-repo (WP-603) | Q-695 |
| `@aws-sdk/client-athena` and `@aws-sdk/client-cloudwatch` (Apache-2.0), at the catalog's AWS SDK version | `packages/adapters-aws` only, served from `@spur/adapters-aws/cost`: the Athena query and the `DocumentsParsed` sum of `spur-cost daily` (WP-608c, NFR-10) | Q-868 |

Dependencies allowed in P7 work packages, each subject to the section 17 license gate:

| Package | Allowed in | Source |
| --- | --- | --- |
| `fflate` (MIT), at the catalog version already used by `packages/graphql` | `packages/edi-core`, the zip container of xlsx workbooks; the SpreadsheetML reader and writer are in-repo, with `saxes` (WP-705) | Q-743, Q-938 |
| `@aws-sdk/client-cognito-identity-provider` (Apache-2.0), at the catalog's AWS SDK version | `packages/adapters-aws` only: `AdminGetUser` in the Cognito pre-token-generation trigger (WP-711, CR-041) | Q-948 |

## Alternatives
- Section 20 lists no decision or alternatives for these libraries. Section 5's reasons for each choice are: Yoga is built on the Fetch API and runs on Lambda and Node unchanged; Pothos gives type-safe resolvers; Zod gives one schema for API input, config JSON and channel settings; the channel clients are mature MIT or Apache-licensed clients; Powertools and ADOT give structured logs, EMF metrics and traces. The spec names no alternatives to compare.
- The Rust codec alternative for EDI codecs is D-01, recorded in ADR-001.

## Consequences
- `apps/api/schema.graphql` is emitted from Pothos and committed, and is a frozen contract.
- Zod schemas are the boundary validation for API input, config JSON and channel settings.
- `decimal.js` carries quantities and amounts (AGENTS.md); `EditypeCodec` lives in `packages/edi-core` (Q-003).
- Channel clients live in `packages/channels` behind the section 11 adapter interfaces.
- The AWS SDK clients used by channels (`@aws-sdk/client-s3`, `@aws-sdk/client-transfer`) live only in `packages/adapters-aws` (AGENTS.md, Q-050).
- Any further runtime dependency needs a work package or ADR that allows it.
- Risk from section 20: clean-room contamination (approved dependency docs are the only library sources agents may read).

## Revisit when
- A major version of Yoga, Pothos or Zod changes the version policy, or a chosen package fails the license gate or osv-scanner.
- A later work package needs a runtime dependency not listed here.
