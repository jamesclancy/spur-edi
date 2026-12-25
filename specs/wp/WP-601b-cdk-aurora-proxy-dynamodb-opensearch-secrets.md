# WP-601b: CDK data stores: Aurora with RDS Proxy, tracking table, OpenSearch domain, secrets
Phase: P6 · Packages: infra/cdk · Depends on: WP-601, WP-005, WP-010, WP-011
Requirements: REQ-ARC-006, REQ-DB-001, REQ-SEC-003, REQ-SEC-004, REQ-SEC-011, REQ-TRK-001, REQ-SRCH-001, NFR-07, NFR-12; section 4 "Logical components" (configuration database, tracking store, search index, secrets); section 7 "Tracking store", "Search index"; ADR-003, ADR-005; Q-690, Q-692

## Goal
The data stacks synthesize: Aurora PostgreSQL Serverless v2 (PostgreSQL 17) encrypted with the
environment key, with a writer and a reader in different AZs and 35-day backups in `prod`, reached
through RDS Proxy that requires TLS; the DynamoDB tracking table built from the single `TRACKING_TABLE`
definition in `packages/tracking` (keys, GSIs, TTL, Streams with new and old images, on-demand,
point-in-time recovery); an Amazon OpenSearch Service domain across AZs with encryption, HTTPS only
and IAM access; and the database secrets in Secrets Manager. Proven offline by assertion tests.

## Inputs
- WP-601 stacks: VPC, application subnets, security groups, KMS key, tags, environment config.
- `packages/tracking/src/table.ts` `TRACKING_TABLE` (the definition the local bootstrap also uses; `packages/adapters-aws/src/bootstrap.ts` shows the CreateTable shape).
- `packages/search/src/template.ts` (index template and ISM policy are installed by the migrate step in WP-606, not by CDK).
- Q-692 (master and application secrets; RDS Proxy authenticates with the application secret).
- `packages/db` migrations (roles `spur_owner` and the application role; RLS) for the secret names the migrate function needs.

## Deliverables
1. **Data stack**: Aurora PostgreSQL Serverless v2 cluster, engine major 17 (version from config, matching Aurora's supported 17.x), min and max ACU from config, writer plus one reader in another AZ (NFR-07), storage encrypted with the environment key, `rds.force_ssl` on in the parameter group (REQ-SEC-004), backup retention 35 days in `prod` and configurable elsewhere (NFR-12), deletion protection in `staging` and `prod`, in the application subnets with no public access.
2. **Secrets**: the master secret (owner role) and an application-role secret, both KMS-encrypted with the environment key, named `spur/<env>/db/owner` and `spur/<env>/db/app` (Q-692). A secret name prefix `spur/<env>/channels/` reserved for channel secrets (`SecretStore`, WP-604), exported for IAM in later stacks.
3. **RDS Proxy** in the application subnets: `requireTLS` on, authentication by the application secret, IAM role scoped to that secret; security group admitting only the API and migrate security groups on the database port.
4. **Tracking stack**: the DynamoDB table built by iterating `TRACKING_TABLE` (partition and sort keys, every GSI with projection ALL, TTL attribute `ttl`, stream `NEW_AND_OLD_IMAGES`, `PAY_PER_REQUEST`, point-in-time recovery), encrypted with the environment key; table and stream ARNs exported. No key strings are typed in `infra/` (REQ-TRK-001).
5. **Search stack**: OpenSearch Service domain (engine version from config), zone awareness across the configured AZs with dedicated or data nodes per config, encryption at rest with the environment key, node-to-node encryption, HTTPS enforced with TLS 1.2 policy, fine-grained access control off and an IAM-only resource policy naming the roles later stacks add (a construct method `grantReadWrite(role)`), public endpoint (section 4: indexer and ingest functions run outside the VPC and use IAM-authenticated endpoints).
6. Outputs: proxy endpoint, cluster endpoints, secret ARNs, table name, stream ARN, domain endpoint.

## Acceptance criteria
- [ ] AC1 The cluster is Aurora PostgreSQL Serverless v2, major 17, storage encrypted with the environment key, not publicly accessible, with a writer and a reader in different AZs (NFR-07, REQ-SEC-004).
- [ ] AC2 The cluster parameter group forces SSL, and RDS Proxy has `RequireTLS: true` and authenticates only with the application secret (REQ-SEC-004, Q-692).
- [ ] AC3 Backup retention is 35 days in `prod`; deletion protection is on in `staging` and `prod` (NFR-12).
- [ ] AC4 The owner and application secrets exist in Secrets Manager, encrypted with the environment key, and no secret value appears in the synthesized template (REQ-SEC-003, REQ-DB-006).
- [ ] AC5 The tracking table's keys, every GSI, TTL attribute, stream view type, billing mode and point-in-time recovery match `TRACKING_TABLE`; a test compares the synthesized table with the definition so a new GSI in `packages/tracking` fails the test until the stack follows (REQ-TRK-001, CR-035, CR-036).
- [ ] AC6 The OpenSearch domain is zone-aware across the configured AZs, encrypted at rest with the environment key, node-to-node encrypted, HTTPS-only with a TLS 1.2 policy, and its access policy names specific roles, never `*` without a condition (REQ-SEC-004, REQ-SEC-011, ADR-005).
- [ ] AC7 Only the API and migrate security groups can reach RDS Proxy on the database port; nothing reaches the cluster directly except the proxy and migrate (REQ-SEC-011).
- [ ] AC8 Synth for all three environments still runs offline with no credentials (Q-690).

## Test plan
- Assertion tests per stack and environment, including the table-versus-definition comparison (AC5) and a template scan for secret values (AC4).

## Out of scope
- Running migrations, creating roles or installing the index template (WP-606). Lambda functions and their grants beyond the construct methods they will call (WP-602 and later).
- Analytics resources (WP-609). Alarms (WP-605). Deploying (Q-690).

## Size
About 800 to 1,100 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
