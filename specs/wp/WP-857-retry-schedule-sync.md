# WP-857: Housekeeping finishes poll schedule syncs that failed
Phase: P8 · Packages: packages/engine, apps/api, apps/worker, infra/cdk, docs/runbooks · Depends on: WP-309c, WP-311, WP-604
Requirements: REQ-CH-002, REQ-SEC-011, REQ-ARC-002; Q-289, Q-1263

## Goal
Under `aws` the API applies a tenant's poll schedules after each publish. When EventBridge Scheduler
or the tracking table fails then, or the process stops partway, the publish succeeds and the schedules
stay out of step until the tenant's next publish. When this is done, housekeeping finishes the sync
within about 15 minutes of the fault clearing.

## Deliverables
1. `packages/engine/src/runs/schedule-retry.ts`: the pending entry and `retryPendingSchedules`.
2. `syncingSnapshots` notes the tenant before its sync and clears it after.
3. The `every15m` pass retries under `aws`; `schedulesSynced` and `schedulesFailed` in its result.
4. The housekeeping role may manage poll schedules and read config snapshots.

## Acceptance criteria
- [ ] AC1 A tenant is pending from before its sync until the sync succeeds. Parallel publishes lose no
  tenant, and a newer pending version is not cleared by an older one (REQ-CH-002).
- [ ] AC2 The pass applies the current configuration of each pending tenant, removals included, and
  clears it (REQ-CH-002).
- [ ] AC3 A tenant that fails again stays pending, the others still sync, and the pass throws, so its
  alarm sees it (REQ-CH-002).
- [ ] AC4 Only the `aws` runtime retries (REQ-ARC-002, Q-289).
- [ ] AC5 The housekeeping role gains only the poll group's schedules, the poll scheduler role and
  config snapshot reads (REQ-SEC-011).

## Test plan
Unit tests for each criterion and the CDK role tests.

## Out of scope
- Schedules left behind when a partly applied version is replaced before its sync finishes.
- Tenants whose sync failed before this is deployed: their next publish syncs them, as today.
- Proof on a real AWS account (CR-131).

## Frozen contracts
None.

## New dependencies
None.
