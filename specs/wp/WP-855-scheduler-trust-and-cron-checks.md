# WP-855: EventBridge Scheduler can assume its roles, and invalid schedules are refused on save
Phase: P8 · Packages: infra/cdk, packages/domain, packages/adapters-aws, apps/api, docs/guide · Depends on: WP-602, WP-604, WP-309c, WP-810b
Requirements: REQ-SEC-011, REQ-CH-002, REQ-DB-004; Q-289

## Goal
Two faults stop scheduled polls.

1. The execution roles of the poll, housekeeping and provider-reconcile schedules trust EventBridge
   Scheduler only for `aws:SourceArn` values of the form `schedule/<group>/<name>`. AWS requires the
   ARN of the schedule group (`schedule-group/<group>`) and says not to use a schedule or a name
   prefix. Scheduler could therefore not assume the roles. No test on a real account has run.
2. `upsertChannel` and bundle import accept any text as `scheduleCron`. One cron the store refuses
   fails the sync of every schedule of the tenant, with only a log line.

When this is done the roles trust the schedule groups, and an invalid schedule is an error on the
field when the channel is saved or the bundle is previewed.

## Deliverables
1. `infra/cdk/src/constructs/scheduler-principal.ts`, used by the three roles.
2. `packages/domain/src/cron.ts`: the cron parser moved from `packages/adapters-aws`, and
   `cronProblem(cron, scheduler)`. `toSchedulerCron` uses it, with unchanged results.
3. `channelInputErrors` checks the cron and the time zone, for channel saves and bundle imports.

## Acceptance criteria
- [ ] AC1 Every scheduler role's trust names this account and the schedule group's ARN, and no
  schedule ARN (REQ-SEC-011).
- [ ] AC2 A cron neither scheduler can run is a `CONFIG_INVALID` error on `scheduleCron`, under every
  runtime (REQ-CH-002).
- [ ] AC3 A cron only node-cron can run is refused under `aws` and accepted elsewhere (Q-1262).
- [ ] AC4 A bundle channel with an invalid cron or time zone is refused, naming the channel and the
  field, never the value (REQ-CON-008).

## Test plan
Unit tests for each criterion; the existing converter and schedule store tests stay unchanged.

## Out of scope
- Retrying a failed schedule sync, or isolating one failing schedule from the others.
- A local worker following cron changes while it runs (Q-289).
- Proof on a real AWS account (CR-131).

## Frozen contracts
None.

## New dependencies
None.
