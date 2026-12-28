# 20. Open decisions and risks

Each decision below has a default that this spec already assumes, so the factory can start; the human gatekeeper confirms or changes it by the gate shown. Changing a default after its gate costs rework.

## Decisions

| Id | Decision | Default in this spec | Alternatives | Decide by |
| --- | --- | --- | --- | --- |
| D-01 | Backend language | TypeScript throughout; `edi-core` behind an interface | Rust `edi-core` via napi-rs (Lambda) and wasm-bindgen (browser); all-Rust backend with async-graphql and rquickjs | G1, from the codec benchmark (REQ-GRM-014) |
| D-02 | Data stores at 10 million documents a day | Aurora PostgreSQL for configuration; DynamoDB for pipeline tracking; OpenSearch for console search; S3 and Athena for analytics | Postgres only (fails write volume); DynamoDB only (weak ad-hoc search); Aurora DSQL (check current limits) | G0 |
| D-03 | Search engine | Amazon OpenSearch Service, managed domain | OpenSearch Serverless; ClickHouse Cloud | G0 |
| D-04 | Compute for the process stage under steady load | Lambda with SQS batching | ECS Fargate consumers for process and deliver, same handlers | G6, from load test cost per million documents |
| D-05 | Script engine | QuickJS WASM | isolated-vm (V8, native build) | P6 (WP-610), from REQ-SCR-014 measured on a 1,024 MB arm64 Lambda; moved from G2 on 2026-12-23 (Q-251) |
| D-06 | Tenancy | Multi-tenant from day one: tenant keys plus RLS on configuration | One deployment per customer | G0 |
| D-07 | Infrastructure as code | AWS CDK v2 | SST v3 | G0 |
| D-08 | Web hosting | OpenNext on AWS via CDK | Vercel; Amplify Hosting | G0 |
| D-09 | Identity provider | Cognito, generic OIDC in code | Auth0, Microsoft Entra ID | G0 |
| D-10 | X12 definitions | Customer-supplied, imported | License from ASC X12 or an authorised data partner | G1 |
| D-11 | Product name and license | Decided: Spur EDI, MIT license | None; decided | Before first external release |

## Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Clean-room contamination: an agent reads third-party EDI translator code | License or copyright exposure | Rules in section 1; network allowlist for builders; sources declared per PR; legal review if distributed |
| X12 definitions are copyrighted | Cannot ship X12 grammars | Importer for customer-supplied guides; legal review before bundling anything beyond envelopes |
| Request costs at volume (S3 PUTs, SQS requests, DynamoDB writes) | Cost per document higher than planned | Per-file and per-chunk objects, fused stages, batching; cost per million documents tracked as a metric from P3 |
| QuickJS speed on heavy mappings | Translate latency and Lambda cost | Local benchmark at G2; budget measured on Lambda and D-05 decided in P6 (WP-610); isolated-vm fallback behind the `ScriptRuntime` port |
| Search index lag behind DynamoDB | Console shows stale status for seconds | Detail pages read DynamoDB directly; lists show index time; alarm on stream iterator age |
| Lambda limits for very large files | Files over the cap fail | 50 MB cap in v1; Fargate path in v1.1 |
| Merge-per-run correctness under concurrency | Missing or duplicated documents in merged files | Batch records with atomic counters and conditional writes; chaos tests in holdout set A |
| Partners require fixed source IPs | Polling and delivery blocked | NAT Elastic IPs per environment, shown in the UI |
| EDIFACT directory parsing edge cases | Wrong grammars generated | Importer golden tests across several directory releases |
| Spec drift during the build | Agents build to stale requirements | Change-request process; spec versioned in the repo; gate reports list open requests |
| Prompt injection through the MCP server (P8): partner-controlled text reaches an assistant | An assistant acts on a partner's text | Data marking (REQ-MCP-006); write tools only after a human confirms (REQ-MCP-007); no config or secret tools |
| Payload content sent to an assistant's model provider (P8, Q-957) | Personal and commercial data leaves the tenant's control | Off by default; Admin opt-in with a warning; Operator and above only; enforced by the API; every read audited; size limit (REQ-MCP-010) |
| A scoped membership leaks another partner's documents (P8) | Data exposure inside a tenant | Scope applied in queries, not after; cross-scope suite on every path (REQ-SEC-015); scoped roles limited to Operator and Viewer |
| A tenant's identity provider asserts someone else's email (P8) | Account takeover across tenants | Users of a tenant provider reach that tenant only; invitations refuse other tenants' providers (REQ-SEC-014, REQ-SEC-016) |
| Webhook volume at 10 million documents a day (P8) | Queue cost, slow receivers | Events batched per subscription, filters, retries bounded to 24 hours (REQ-API-016) |
| The visual view changes a mapping's behaviour on save (P8) | Wrong outputs after a visual edit | Span-preserving printer, generate-and-compare property test, compile and test cases unchanged (REQ-WEB-015) |

## Sources

- [AWS Lambda adds Node.js 24](https://aws.amazon.com/about-aws/whats-new/2025/11/aws-lambda-nodejs-24)
- [Next.js blog](https://nextjs.org/blog): 16.x releases and security release cadence
- [GraphQL Yoga AWS Lambda integration](https://www.the-guild.dev/graphql/yoga-server/docs/integrations/integration-with-aws-lambda)
- [Pothos GraphQL](https://pothos-graphql.dev/)
- [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten)
- [Spec-Driven Development (arXiv 2602.00180)](https://arxiv.org/html/2602.00180v1)
- [The dark factory pattern: holdout scenarios and digital twins](https://hackernoon.com/the-dark-factory-pattern-moving-from-ai-assisted-to-fully-autonomous-coding?embedable=true)
