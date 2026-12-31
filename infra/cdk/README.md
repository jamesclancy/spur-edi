# @spur/infra-cdk

The AWS CDK v2 app for the spur environments `test`, `staging` and `prod` (ADR-008, section 4).
Synth runs offline: no AWS credentials, no context lookups. Nothing in this repository deploys;
deploys are run by a human with credentials (Q-690).

## Stacks

Each environment gets stacks named `spur-<env>-<stack>`. Every resource is tagged `spur:env` and
`spur:component` for cost allocation (NFR-10).

| Stack | Contents |
| --- | --- |
| `keys` | The environment's customer-managed KMS key, rotation on, alias `alias/spur-<env>` (REQ-SEC-003). Its policy lets two services use it for one resource each, by encryption context: CloudWatch for the alarm topic, EventBridge for the inbound events DLQ (WP-605). |
| `auth` | Cognito user pool `spur-<env>` (WP-603b, ADR-010): sign-in by email, email required and verified, optional TOTP MFA, its hosted domain, optional SAML or OIDC federation from config, and the console's confidential app client, whose secret goes into `spur/<env>/web/oidc-client`. See "Sign-in" below. |
| `network` | One VPC across the configured AZs: public subnets with a NAT gateway and Elastic IP per AZ (REQ-ARC-004), `application` subnets (API, `migrate`), `channel` subnets (`poll-channel`, `job-deliver`) whose network ACL denies the VPC CIDR and the private and special-purpose ranges of REQ-SEC-012 (CR-038, Q-701), S3 and DynamoDB gateway endpoints, and security groups for later stacks. Outputs: `NatElasticIp<n>` and `EgressAddresses` (comma-separated, for `SPUR_EGRESS_ADDRESSES`). |
| `storage` | The payload bucket `spur-<env>-payloads`: SSE-KMS with the environment key, TLS 1.2 only, versioned, public access blocked, CORS for presigned PUT and GET from the console, and lifecycle rules by the `spur-retention` object tag (Q-703). |
| `data` | Aurora PostgreSQL Serverless v2 (17.x from config) encrypted with the environment key, a writer and a reader in different AZs, `rds.force_ssl` on, in the application subnets (REQ-SEC-004, NFR-07, NFR-12). Secrets `spur/<env>/db/owner` (master, `spur_owner`) and `spur/<env>/db/app` (`spur_app`), KMS-encrypted (Q-692). RDS Proxy `spur-<env>-db-proxy`: TLS required, authenticates with the application secret only. The cluster's security group admits only RDS Proxy and migrate. Exports the endpoints, secret ARNs and the ARN pattern `spur/<env>/channels/*` reserved for channel secrets (WP-604). |
| `tracking` | DynamoDB table `spur-<env>-tracking`, built by iterating `TRACKING_TABLE` from `@spur/tracking` (keys, GSIs, TTL, Streams with new and old images, on-demand, point-in-time recovery), encrypted with the environment key. No key name is typed in `infra/` (REQ-TRK-001). Exports the table name, ARN and stream ARN. |
| `workers` | The job queues `spur-<env>-{ingest,process,flush,deliver}`, SSE-KMS with the environment key, each with a DLQ (`maxReceiveCount` 5, 14 days) and a visibility timeout six times its consumer's timeout. Functions `spur-<env>-<name>` (Node.js 24, arm64, esbuild ESM bundles, one fixed-name role each): `poll-channel` (ingest queue, Q-691) and `job-deliver` in the channel subnets with reserved concurrency; `job-process`, `job-flush`, `housekeeping` and `indexer` outside the VPC; `channel-test`, the API's connection test (Q-725), in the channel subnets. SQS sources use batch size 10 with `ReportBatchItemFailures`. Housekeeping runs every 15 minutes and daily from EventBridge Scheduler. The indexer reads the table stream (`TRIM_HORIZON`, bisect on error, bounded retries, on-failure DLQ) and is granted the domain through `SearchStack.grantReadWrite`. The poll schedule group `spur-<env>-polls` and its role, which may only send to the ingest queue (Q-289). `WorkersStack.grantChannelTestInvoke(role)` lets the API role (WP-602b) invoke `channel-test`. The large-file path (CR-044, WP-709b): the queue `spur-<env>-large` with its DLQ, the EventBridge Pipe `spur-<env>-large` (batch size 1) that starts one task per message with the body as `SPUR_JOB` and the receive count as `SPUR_JOB_RECEIVE_COUNT`, the ECS cluster `spur-<env>-large` with no service, and the arm64 Fargate task definition `spur-<env>-large` (size, ephemeral storage, timeout and the large-file cap from `largeFiles` in the config) in the channel subnets without a public IP, from the worker image (`apps/worker/Dockerfile` over the bundle of `apps/worker/src/task/large.ts`). Its roles: `-large-task` (the data access of `job-process` and `job-deliver` together), `-large-execution` (image pull, log) and `-large-pipe`. Exports the queue URLs and ARNs, DLQ ARNs, function names, the `channel-test` ARN, the schedule group and the scheduler role ARN. |
| `api` | API Gateway HTTP API `spur-<env>-api` (payload format 2.0, JSON access logs to `/aws/apigateway/spur-<env>-api` without bodies or headers): `ANY /graphql`, `GET /healthz` and `GET /readyz` to `api`, `POST /inbound/{tenant}/{channel}` to `inbound-http` (REQ-API-010). Both functions run in the application subnets with the API security group (443 out, 5432 to RDS Proxy only, Q-701). `api` gets `SPUR_DATABASE_SECRET_ARN` (the application secret, the only database secret it may read) and `SPUR_DATABASE_HOST` (the RDS Proxy endpoint) instead of a URL (Q-692), `SPUR_ENV=production`, `SPUR_EGRESS_ADDRESSES` from the NAT Elastic IPs, the persisted-document manifest in its bundle, and `SPUR_CHANNEL_TEST_FUNCTION`; its role may manage schedules only in the poll group, pass only the poll scheduler role, read and write channel secrets, call the search domain and invoke `channel-test`. `inbound-http` refuses bodies over 4 MiB (Q-693) and needs no database. With `functions.api.provisionedConcurrency` above 0, API Gateway calls an alias with that provisioned concurrency (NFR-11). Outputs: the endpoint and API id, which WP-603 puts behind CloudFront and WAF (Q-694). |
| `search` | OpenSearch Service domain `spur-<env>-search`: zone awareness across the AZs, encryption at rest with the environment key, node-to-node encryption, HTTPS only with a TLS 1.2 policy, fine-grained access control off. The public endpoint takes IAM-signed requests only; the resource policy names the roles passed to `SearchStack.grantReadWrite(role)` (a role from another stack needs a fixed `roleName`). The index template and ISM policy are installed by `migrate` (WP-606). |
| `mcp` | Only with `mcp.enabled` (WP-820, Q-956; off by default): the hosted MCP server's function `spur-<env>-mcp` (`apps/mcp/src/hosted-lambda.ts`) outside the VPC, whose role holds only its log group and tracing (no table, bucket, secret, key or database); the regional REST API `spur-<env>-mcp` (stage `live`, stage throttling from `mcp.throttle`, execution logs off, execute-api endpoint off) on `mcp.domainName` with a TLS 1.2 certificate and alias records; and the regional web ACL `spur-<env>-mcp` (a per-IP rate rule from `mcp.perIpLimit` and the API's managed common rule set) on that stage. A REST API because AWS WAF attaches to REST API stages, not HTTP APIs. The server calls the API at `https://<domains.api>` with each caller's token. Its alarms are in `observability`; the deploy smoke-tests it (`bin/mcp-smoke.ts`). |
| `observability` | The alarm topic `spur-<env>-alarms` (SSE-KMS with the environment key; only this account's CloudWatch alarms may publish; email subscriptions from `observability.alarmEmails`), the section 16 alarms, each tagged `spur:alarm-id` with a runbook in `docs/runbooks/` (WP-605), and the dashboard `spur-<env>`; with `cost.monthlyBudgetUsd` set, the budget `spur-<env>-monthly-cost` (WP-608c). It names the other stacks' resources by their fixed names, so it imports only the key. |

Every function the app runs (the ten in `workers`, `api` and `inbound`, and the console server)
has active X-Ray tracing and the ADOT layer from `observability.adotLayerArn`, started through
`AWS_LAMBDA_EXEC_WRAPPER=/opt/otel-handler`, so one inbound file is one trace across stages
(section 16). Each role gets `xray:PutTraceSegments` and `xray:PutTelemetryRecords` on `*`, which
have no resource-level permissions. CDK's deploy-time handlers (the console asset upload, the SES
activation) are not traced (Q-811). Every function log group has `logRetentionDays`, and no
log group has a subscription.

Every function gets the `aws` adapter environment of `awsAdapterEnvSchema` (WP-604b) with
`SPUR_RUNTIME=aws`, typed so a missing or misspelt variable fails to compile. Synth fails if any
function in any stack of the app sets `NODE_TLS_REJECT_UNAUTHORIZED`, `SPUR_DATABASE_URL`, a
password, AWS access keys or an `AWS_ENDPOINT_URL*` override (P6 note 3). The check matches
resources by type and reads their rendered properties, so escape-hatch overrides are caught.

Each role uses the environment key only for `kms:Decrypt`, plus `kms:GenerateDataKey` where it
writes, each limited by `kms:ViaService` to the services it uses (SQS, S3, DynamoDB, Secrets
Manager). The queues name the key on the L1 resource, so CDK's queue grants add no key statements.
`poll-channel` and `job-deliver` cap their SQS pollers at their reserved concurrency, so throttled
batches cannot reach the DLQ without failing.

Network ACLs do not filter traffic to Amazon DNS or to the instance metadata service, so the
channel NACL does not block the metadata service. The control for that is that Lambda has no
metadata service and no EC2 instance or container task runs in the VPC (Q-701 point 3).

The inbound, edge, web and auth stacks are described in their source files.

## Synth

```sh
pnpm --filter @spur/infra-cdk synth -c env=test
pnpm --filter @spur/infra-cdk synth -c env=staging
pnpm --filter @spur/infra-cdk synth -c env=prod
```

`synth` first builds the workspace packages the functions import (their `dist`) and runs the web
codegen, whose persisted-document manifest goes into the `api` bundle (REQ-API-006), then bundles
each function entry with esbuild, offline. The QuickJS sandbox's worker file and WebAssembly
binary are copied into each worker bundle. Only the functions that compile mapping scripts
(`api`, `import` and `migrate`, the entries with `compiles: true`) ship esbuild: it refuses to run bundled,
so it stays external and its package goes into the asset with the `@esbuild/linux-arm64` binary
of the same version; every other bundle gets a stub that throws if a compile is ever attempted
(WP-608k, Q-927). An x64 host has that binary package only because `pnpm-workspace.yaml` sets
`supportedArchitectures` (`os: current, linux`, `cpu: current, arm64`, Q-926); without it the
bundle fails with an error naming the package. The templates land in `infra/cdk/cdk.out/`. `pnpm --filter @spur/infra-cdk test` synthesizes all
three environments with dummy account ids and checks them with `aws-cdk-lib/assertions`.

## Environment config

`src/config/<env>.ts` holds one file per environment, validated by the Zod schema in
`src/config/schema.ts`. An invalid config fails synth with a message naming the field.

| Field | Meaning |
| --- | --- |
| `account`, `region` | Placeholders. Real values come from `-c account=<id> -c region=<region>` or `SPUR_AWS_ACCOUNT_ID` and `SPUR_AWS_REGION`. |
| `availabilityZones` | Explicit AZ names (at least two, all in the region), so synth needs no lookup. Override with `-c azs=a,b` or `SPUR_AWS_AZS` when the region changes. |
| `vpcCidr` | IPv4 CIDR, /16 to /20. Subnets are four bits longer. |
| `natGateways` | Must equal the number of AZs: one NAT gateway and Elastic IP per AZ. |
| `retention.payloadDays` | Expiry of objects tagged `payload` (default 90, REQ-BLOB-003). |
| `retention.archiveDays` | Expiry of objects tagged `archive`. Required, no default (Q-703). |
| `retention.noncurrentVersionDays` | How long versioning keeps overwritten or deleted objects (NFR-12). |
| `payloadBucketName` | Optional; defaults to `spur-<env>-payloads`. Override with `-c payloadBucketName=`. |
| `consoleOrigins` | HTTPS origins allowed by the bucket's CORS rule. Override with `-c consoleOrigin=`. |
| `database.engineVersion` | Aurora PostgreSQL 17.x minor version (ADR-003). |
| `database.minCapacity`, `database.maxCapacity` | Serverless v2 capacity in ACUs (0.5 to 256, steps of 0.5). |
| `database.backupRetentionDays` | Backups and point-in-time recovery window; must be 35 in `prod` (NFR-12). |
| `search.engineVersion` | OpenSearch version, e.g. `3.7` (ADR-005). |
| `search.dataNodes`, `search.dataNodeInstanceType` | Data nodes, a multiple of the number of AZs (at most three AZs). |
| `search.masterNodes`, `search.masterNodeInstanceType` | Optional dedicated master nodes (3 or 5); set both or neither. |
| `search.volumeSizeGiB` | gp3 volume per data node. |
| `functions.<name>` | `memoryMiB` and `timeoutSeconds` per function; `reservedConcurrency` for `pollChannel` and `deliver`. `channelTest` times out within 25 s (the API waits for it); `api` and `inboundHttp` within 29 s (API Gateway's limit); `api.provisionedConcurrency` defaults to 0 (off). |
| `logRetentionDays` | Retention of every function's log group (a CloudWatch Logs value). |
| `observability.alarmEmails` | Email addresses subscribed to the alarm topic; default none. |
| `observability.periodSeconds` | Period of the alarms whose window section 16 does not give (default 300). |
| `observability.channelPollWindowSeconds` | Window in which three failed polls raise the alarm (default 3600, at most 10800: Metrics Insights reads three hours, REQ-CH-011). |
| `observability.adotLayerArn` | The ADOT Node.js arm64 layer version, in the config's region (Q-811). |
| `cost.monthlyBudgetUsd` | NFR-10: the monthly AWS Budgets amount for costs tagged `spur:env=<env>`, alerting the alarm topic on actual and forecast cost over 100%. Unset (no budget) until G6 fixes it (WP-608c). |
| `indexerStream` | The indexer's stream `batchSize`, `maxBatchingWindowSeconds` and `retryAttempts`. |
| `channelAllowedNetworks` | Operator CIDRs channels may reach (`SPUR_CHANNEL_ALLOWED_NETWORKS`, REQ-SEC-012); default none. |
| `mailSender` | `SPUR_SES_SENDER`; a placeholder until the real zone is set (Q-730, Q-776). |
| `auth.selfSignUp` | Lets people create their own account; off by default. |
| `auth.domain` | The hosted sign-in domain: `{ prefix }` (a Cognito domain, unique in the region) or `{ customDomain }` (a host in the zone, with a certificate and an alias record). |
| `auth.passwordPolicy` | Minimum length (default 12), required character classes (all on), temporary password validity (3 days). |
| `auth.threatProtection` | `off` (Essentials plan), `audit` or `enforced` (Plus plan, Cognito threat protection). |
| `auth.tokenValidity` | Access and ID token minutes (default 60), refresh token days (default 30; 7 in `staging` and `prod`). |
| `auth.identityProviders` | SAML (`metadataUrl`) or OIDC (`issuer`, `clientId`, `scopes`) providers; none by default. Each must map `attributeMapping.email` and `attributeMapping.emailVerified`, or synth fails naming the provider (CR-039 option D). An OIDC provider's client secret is read at deploy from `spur/<env>/auth/idp/<name>`, which the operator creates. |
| `mcp.enabled`, `mcp.domainName` | The hosted MCP server (WP-820): off by default; on, it needs `mcp.domainName` (in the zone, apart from the other domains) and `auth.mcpClient` (WP-819), whose id is its audience. `mcp.callsPerMinute` (60), `mcp.allowedOrigins` (none), `mcp.function`, `mcp.perIpLimit` (3000 per WAF window) and `mcp.throttle` (100 per second, burst 200) tune it. |
| `deletionProtection` | Stack termination protection, and deletion protection of the cluster and the table; must be true in `staging` and `prod`. |
| `removalPolicy` | `retain` or `destroy` for the key, bucket and Elastic IPs; must be `retain` in `staging` and `prod`. |

Objects tagged `staging` (staged uploads, Q-073) always expire after one day. Untagged objects
(config snapshots, bundles, mapping test files) never expire.

## Deploying to the test account (human-run, G6)

Deploys need credentials, so no agent and no pull request workflow runs them (Q-690,
REQ-SEC-011). Running these commands against the `test` account is a step of the G6 checklist
(`docs/runbooks/g6-verification.md`, WP-608c). With credentials for the test account in the
shell:

```sh
cd infra/cdk
pnpm exec cdk bootstrap aws://<test-account-id>/<region> -c env=test -c account=<test-account-id> -c region=<region> -c azs=<az1>,<az2>
pnpm exec cdk deploy --all -c env=test -c account=<test-account-id> -c region=<region> -c azs=<az1>,<az2>
```

Record the `EgressAddresses` output of `spur-test-network`; partners allowlist these addresses.

In `test` the removal policy is `destroy`: `cdk destroy --all -c env=test ...` deletes the key
(after a 30-day wait) and the Elastic IPs, and fails on a bucket that still holds objects, so
empty the bucket first. `staging` and `prod` retain the key, the bucket, the Elastic IPs, the
cluster, the secrets, the table and the domain, and their stacks are termination-protected.

## Sign-in

The `auth` stack's user pool issues the tokens the API and the console verify with generic OIDC
(ADR-010). Every function gets `SPUR_OIDC_ISSUER` (the pool's issuer,
`https://cognito-idp.<region>.amazonaws.com/<pool id>`, whose discovery serves the JWKS) and
`SPUR_OIDC_AUDIENCE` (the console client's id, which Cognito access tokens carry as
`client_id`); the `api` function also gets `SPUR_OIDC_USERINFO_URI`, the hosted domain's
`/oauth2/userInfo`, where it reads verified emails (P6 note 4, CR-039). The console server gets
the same issuer and client id as `OIDC_ISSUER` and `OIDC_CLIENT_ID`, and `OIDC_SCOPE=openid email
profile`, the client's scopes.

The console client allows only the authorization code grant, with the callback
`https://<console>/auth/callback` and the logout URL `https://<console>/`. Cognito's discovery
publishes no end-session or revocation endpoint, so the console gets the hosted domain as
`OIDC_HOSTED_DOMAIN`: sign-out clears the console session, revokes the refresh token at
`<domain>/oauth2/revoke`, and ends the hosted-login session at
`<domain>/logout?client_id=<client id>&logout_uri=https://<console>/` (the CSP's `form-action`
allows that domain). Its secret is copied
by CloudFormation from the client into `spur/<env>/web/oidc-client` (the template holds a
`Fn::GetAtt` only, never the value); the console reads it through the secrets extension.

The pool requires an email and confirms it by code before a self-registered account can sign in,
and keeps a changed address unverified, and out of tokens, until it is confirmed. A federated
provider must map `email_verified` from its own claim. These are a second layer: the API stores an
email only when the token or userinfo says it is verified (REQ-SEC-013). Administrators who
create users should send the invitation to the address and leave `email_verified` to Cognito
(Q-815).

**Per-tenant MFA (CR-041).** MFA is optional with TOTP for every user (Q-699); a tenant admin
can require it (`setTenantMfaRequired`), and the API then refuses every user request for that
tenant whose access token does not state MFA. The pool's pre-token-generation trigger
(`spur-<env>-pre-token-generation`, event version 2, which both feature plans allow) adds
`spur_amr: ["mfa"]` to the access token after a hosted or SDK sign-in of a user whose TOTP factor
is enabled and preferred, read with `AdminGetUser` on this pool only. Cognito does not let a
trigger set `amr` itself (Q-947). A token refresh adds nothing (Q-949), so in such a tenant a user
signs in again when the access token expires; federated users get nothing from the trigger. API
keys are not affected (CR-041): keys created before the setting was turned on stay valid, so rotate
them when turning it on. Real sign-in against the deployed pool is a step of the G6 checklist
(Q-690), including whether a silent `/authorize` from a managed-login session runs the trigger
again as `TokenGeneration_HostedAuth`.

## Edge secrets: who can see them and how to rotate them

Three generated secrets guard the CloudFront edge (WP-603, Q-694, Q-775):

| Secret | Sent by | Checked by |
| --- | --- | --- |
| `spur/<env>/edge/origin` | the API distribution, as `x-spur-origin-secret` | the `api` and `inbound-http` functions (constant-time) |
| `spur/<env>/web/origin` | the console distribution, as `x-spur-origin-secret` | the console's `proxy.ts` (constant-time, fails closed) |
| `spur/<env>/web/console-marker` | the console server, as `x-spur-console`, on its API calls | the API web ACL: its `PerIp` rule leaves requests with the exact marker out |

The templates hold only `{{resolve:secretsmanager:...}}` references, and the functions read the
values through the Parameters and Secrets extension. But CloudFormation resolves the references
at deploy, so **the values are visible in plain text** to anyone who can read the distribution
config (`cloudfront:GetDistributionConfig`) or the API web ACL (`wafv2:GetWebACL`), and in the
CloudFront and WAF consoles. WAF's sampled requests (`wafv2:GetSampledRequests`) record request
headers, so they show the console marker too. They are a second line, not credentials: the API still authenticates
every request, and the console marker only moves console traffic from the API's per-IP budget to
the console web ACL's per-IP rule (keyed on the browser's address). Keep those read permissions to
operators, and rotate after anyone who held them leaves or a value may have leaked.

The functions cache a value for the container's life, so rotate in this order, which never
refuses a good request for longer than a container refresh:

1. Write a new value: `aws secretsmanager put-secret-value --secret-id spur/<env>/edge/origin
   --secret-string "$(openssl rand -hex 32)"` (likewise for the web secrets).
2. `cdk deploy` the stack that sends it (deploy `web` before `edge`: the edge reads the marker) (`spur-<env>-edge` for both API values, `spur-<env>-web`
   for the console origin), so CloudFront and WAF pick up the new value.
3. Publish a new version of each checking function, or update its configuration, to drop the cached
   value: `api` and `inbound-http` for the edge origin, `spur-<env>-web-server` for the web origin
   and the marker. Until then, requests are refused with 403 (origin) or counted per IP (marker).

## Operations notes

These notes need no procedure of their own, so they live here rather than in `docs/runbooks/`
(WP-605).

- **SES rule set activation.** With `inbound.ses.active`, the inbound stack activates its rule set
  through a custom resource. Deleting that resource (turning `active` off, or deleting the stack)
  calls `SetActiveReceiptRuleSet` without a name, which deactivates **whichever rule set is active
  in the region**, even one another stack activated since. Re-activate the right set afterwards.
- **Alarm topic.** Confirm each email subscription from the message SNS sends. Alarms publish only
  while the key policy's CloudWatch statement and the topic policy stay as committed.
