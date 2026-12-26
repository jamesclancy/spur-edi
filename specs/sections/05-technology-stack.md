# 5. Technology stack

One language end to end: TypeScript on Node.js 24 LTS, with Next.js 16 in front and GraphQL Yoga on Lambda behind. Versions below are pinned in the lockfile and kept current by Dependabot, which waits 7 days after a release before proposing it (CR-045); each choice is an ADR in Phase 0.

| Area | Choice | Version policy | Reason |
| --- | --- | --- | --- |
| Language | TypeScript, `strict`, ESM only | Latest 5.x | Shared types across UI, API, engine and SDK |
| Runtime | Node.js 24 LTS, arm64 | Lambda `nodejs24.x`, supported to April 2028 ([AWS](https://aws.amazon.com/about-aws/whats-new/2025/11/aws-lambda-nodejs-24)) | LTS runtime, lower Graviton cost |
| Monorepo | pnpm workspaces and Turborepo | Latest | Task graph, remote cache, affected-only CI |
| Frontend | Next.js 16 App Router, React 19.2 | Latest 16.x minor; apply monthly security releases ([Next.js blog](https://nextjs.org/blog)) | Required by the brief |
| UI kit | Tailwind CSS 4, shadcn/ui on Radix, TanStack Table, Monaco Editor, React Flow, react-hook-form | Latest | Accessible primitives, data grids, code editor, lineage graph |
| GraphQL server | GraphQL Yoga 5 | Latest 5.x | Built on the Fetch API, runs on Lambda and Node unchanged ([Yoga docs](https://www.the-guild.dev/graphql/yoga-server/docs/integrations/integration-with-aws-lambda)) |
| Schema | Pothos, code-first, plugins: relay, scope-auth, zod, dataloader | Latest | Type-safe resolvers; SDL emitted and committed |
| GraphQL client | GraphQL Codegen client preset, trusted documents, TanStack Query | Latest | Typed operations, persisted queries in production |
| Configuration database | PostgreSQL 17; Aurora PostgreSQL Serverless v2 in AWS | Match Aurora’s supported major | Relational configuration, uniqueness, RLS; low write volume |
| Tracking store | Amazon DynamoDB on-demand with Streams and TTL; DynamoDB Local in development | AWS SDK for JavaScript v3 | Horizontal write scaling for about 100 million tracking writes a day; conditional writes for leases |
| Search index | Amazon OpenSearch Service; OpenSearch container locally | Latest version the service supports | Ad-hoc filters, partial-text search and aggregations for the console |
| Analytics | Amazon Data Firehose to S3 as Apache Iceberg tables, queried with Athena | Managed | Long-range reporting without load on the tracking store |
| ORM and migrations | Drizzle ORM, drizzle-kit (configuration database only) | Latest | SQL-first, light cold start |
| Validation | Zod 4 | Latest | One schema for API input, config JSON and channel settings |
| Script sandbox | quickjs-emscripten, asyncify variant | Latest | WASM isolation, no native build, runs in Lambda ([repo](https://github.com/justjake/quickjs-emscripten)) |
| Script compiler | esbuild | Latest | TypeScript to one ES2023 bundle in milliseconds |
| EDI codecs | In-house TypeScript behind the `EditypeCodec` interface; iconv-lite, saxes, decimal.js | Latest | A Rust implementation (napi-rs for Lambda, wasm-bindgen for the browser) is decided at G1 by benchmark (D-01) |
| Compression | zstd from `node:zlib` | Node 24 built-in | Chunk objects and archives |
| Channel clients | ssh2-sftp-client, basic-ftp, nodemailer, imapflow, undici | Latest | Mature MIT or Apache-licensed clients |
| Infrastructure as code | AWS CDK v2 in TypeScript; OpenNext construct for the web app | Latest v2 | First-party AWS tooling, same language |
| Observability | Powertools for AWS Lambda (TypeScript), OpenTelemetry via ADOT | Latest | Structured logs, EMF metrics, traces |
| Tests | Vitest, fast-check, Playwright, Testcontainers, k6 | Latest | Unit, property, end-to-end, integration, load |
| Lint and format | Biome | Latest 2.x | One fast tool, little config |
| Local services | Docker Compose: postgres, dynamodb-local, opensearch, an S3-compatible server under Apache-2.0 or MIT (chosen in WP-002), elasticmq, mock-oauth2-server, mailpit, greenmail, atmoz/sftp, pure-ftpd | Pinned image tags | Offline parity with AWS services |

AWS services used: Lambda, API Gateway HTTP API, SQS, S3, DynamoDB, OpenSearch Service, Data Firehose, Athena, EventBridge Scheduler, Aurora Serverless v2, RDS Proxy, Secrets Manager, KMS, Cognito, Transfer Family (SFTP and AS2), SES, CloudFront, WAF, CloudWatch, X-Ray.
