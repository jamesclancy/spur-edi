# @spur/infra-cdk

The AWS CDK v2 app for the spur environments `test`, `staging` and `prod` (ADR-008, section 4).
Synth runs offline: no AWS credentials, no context lookups. Nothing in this repository deploys;
deploys are run by a human with credentials (Q-690).

## Stacks

Each environment gets stacks named `spur-<env>-<stack>`. Every resource is tagged `spur:env` and
`spur:component` for cost allocation (NFR-10).

| Stack | Contents |
| --- | --- |
| `keys` | The environment's customer-managed KMS key, rotation on, alias `alias/spur-<env>` (REQ-SEC-003). |
| `network` | One VPC across the configured AZs: public subnets with a NAT gateway and Elastic IP per AZ (REQ-ARC-004), `application` subnets (API, `migrate`), `channel` subnets (`poll-channel`, `job-deliver`) whose network ACL denies the VPC CIDR and the private and special-purpose ranges of REQ-SEC-012 (CR-038, Q-701), S3 and DynamoDB gateway endpoints, and security groups for later stacks. Outputs: `NatElasticIp<n>` and `EgressAddresses` (comma-separated, for `SPUR_EGRESS_ADDRESSES`). |
| `storage` | The payload bucket `spur-<env>-payloads`: SSE-KMS with the environment key, TLS 1.2 only, versioned, public access blocked, CORS for presigned PUT and GET from the console, and lifecycle rules by the `spur-retention` object tag (Q-703). |

| `data` | Aurora PostgreSQL Serverless v2 (17.x from config) encrypted with the environment key, a writer and a reader in different AZs, `rds.force_ssl` on, in the application subnets (REQ-SEC-004, NFR-07, NFR-12). Secrets `spur/<env>/db/owner` (master, `spur_owner`) and `spur/<env>/db/app` (`spur_app`), KMS-encrypted (Q-692). RDS Proxy `spur-<env>-db-proxy`: TLS required, authenticates with the application secret only. The cluster's security group admits only RDS Proxy and migrate. Exports the endpoints, secret ARNs and the ARN pattern `spur/<env>/channels/*` reserved for channel secrets (WP-604). |
| `tracking` | DynamoDB table `spur-<env>-tracking`, built by iterating `TRACKING_TABLE` from `@spur/tracking` (keys, GSIs, TTL, Streams with new and old images, on-demand, point-in-time recovery), encrypted with the environment key. No key name is typed in `infra/` (REQ-TRK-001). Exports the table name, ARN and stream ARN. |
| `search` | OpenSearch Service domain `spur-<env>-search`: zone awareness across the AZs, encryption at rest with the environment key, node-to-node encryption, HTTPS only with a TLS 1.2 policy, fine-grained access control off. The public endpoint takes IAM-signed requests only; the resource policy names the roles passed to `SearchStack.grantReadWrite(role)` (a role from another stack needs a fixed `roleName`). The index template and ISM policy are installed by `migrate` (WP-606). |

Network ACLs do not filter traffic to Amazon DNS or to the instance metadata service, so the
channel NACL does not block the metadata service. The control for that is that Lambda has no
metadata service and no EC2 instance or container task runs in the VPC (Q-701 point 3).

Later work packages add the api, workers, inbound, web, auth and observability stacks
(section 6).

## Synth

```sh
pnpm --filter @spur/infra-cdk synth -c env=test
pnpm --filter @spur/infra-cdk synth -c env=staging
pnpm --filter @spur/infra-cdk synth -c env=prod
```

The templates land in `infra/cdk/cdk.out/`. `pnpm --filter @spur/infra-cdk test` synthesizes all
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
