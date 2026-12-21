# ADR-008: Infrastructure as code

Status: Accepted (Gate G0, 2026-12-21)
Date: 2026-12-21
Deciders: spec owner (gatekeeper), Gate G0
Spec refs: D-07; section 5 row Infrastructure as code; section 4 AWS topology; REQ-SEC-011

## Context
- Section 4 lists the AWS topology: one VPC per environment, ten Lambda functions, SQS queues with DLQs, NAT with Elastic IPs, Aurora through RDS Proxy, DynamoDB, OpenSearch, S3, Firehose and more.
- REQ-SEC-011: one IAM role per Lambda, least privilege, no wildcard resources unless AWS requires them.
- Section 5 wants first-party AWS tooling in the same language as the rest of the codebase.

## Decision
The section 20 default: AWS CDK v2.

| Area | Choice | Version policy |
| --- | --- | --- |
| Infrastructure as code | AWS CDK v2 in TypeScript; OpenNext construct for the web app | Latest v2 |

## Alternatives
- SST v3. Not chosen as the default; the spec gives no reason against it. Section 5's reason for CDK is first-party AWS tooling in the same language.

## Consequences
- Infrastructure lives in `infra/` in TypeScript; AWS SDK and CDK imports stay in `packages/adapters-aws` and `infra/` (AGENTS.md).
- The web app is deployed with an OpenNext construct in the same CDK app (ADR-009).
- No section 20 risk is specific to this decision.

## Revisit when
- Gate G0, if the gatekeeper changes D-07.
- CDK v2 cannot express part of the section 4 topology, or a v3 release changes the version policy.
