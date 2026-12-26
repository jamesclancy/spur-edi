# WP-709b: Large-file path infrastructure: queue, EventBridge Pipe and Fargate task
Phase: P7 · Packages: infra/cdk (workers stack: `large` queue and DLQ, Pipe, ECS cluster and Fargate task definition, worker container image asset, roles), apps/worker (Dockerfile for the task image) · Depends on: WP-709, WP-602, WP-601, WP-605
Requirements: section 4 "AWS topology" (DLQ with `maxReceiveCount` 5, channel subnets for traffic to partners, NAT Elastic IPs); section 2 (serverless by default); REQ-SEC-011, REQ-SEC-012; section 16 alarms (any DLQ message); CR-044
Start condition: CR-044 has `Status: approved`. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
The workers stack synthesizes the large-file path of CR-044: a `large` SQS queue with its DLQ, an
EventBridge Pipe that starts one Fargate task per message with the message body as `SPUR_JOB`, an ECS
cluster and an arm64 task definition from the worker image in the channel subnets (so deliveries leave
through the NAT Elastic IPs), and least-privilege roles for the Pipe, the task's execution and the task
itself. The `large` DLQ gets the same alarm as the other DLQs. Nothing runs while no large file waits.
Proven offline by synth and assertion tests; deploying is a human step (Q-690).

## Inputs
- CR-044 open points 2 and 4 (cap and task size) as decided; WP-602's workers stack and its environment builder; WP-605's DLQ alarm construct.

## Deliverables
1. Queue, DLQ (`maxReceiveCount` 5), Pipe with source batch size 1 and the task target.
2. Task definition: arm64, CPU, memory and ephemeral storage from the environment config; the `aws` adapter environment WP-604b defines plus `SPUR_LARGE_FILE_MAX_BYTES`.
3. Roles: the task role has the same data permissions as `job-process` and `job-deliver` together and nothing else; no wildcard resources beyond those AWS requires (REQ-SEC-011).
4. The `ingest` and `job-process` roles may send to `large`.
5. DLQ alarm and a runbook entry in `docs/runbooks/`.

## Acceptance criteria
- [ ] AC1 Assertion: the `large` queue has a DLQ with `maxReceiveCount` 5, and the Pipe reads it with batch size 1 and targets the ECS task with the message body passed as `SPUR_JOB` (CR-044).
- [ ] AC2 Assertion: the task runs on arm64 Fargate in the channel subnets with no public IP, with CPU, memory and storage from the environment config.
- [ ] AC3 Assertion: no ECS service with a desired count above zero exists (section 2: nothing always on).
- [ ] AC4 IAM audit test passes for the new roles; the task role grants no access beyond `job-process` and `job-deliver` combined (REQ-SEC-011).
- [ ] AC5 The `large` DLQ has an alarm with a runbook found by the runbook test (section 16).
- [ ] AC6 `cdk synth` succeeds for `test`, `staging` and `prod`.

## Test plan
CDK assertion tests; the existing IAM audit and runbook tests; a local `docker build` of the task image in the integration lane.

## Out of scope
Running in a real account (Q-690). Fargate consumers for steady load (D-04).

## Size
About 500 to 800 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
