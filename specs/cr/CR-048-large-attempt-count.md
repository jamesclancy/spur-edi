# CR-048: Count the attempts of a `large` job on the artifact item

Raised by: Builder (WP-709), from the revised Q-800 decision · Date: 2026-12-26 · Status: approved
Frozen contracts: `packages/ports/src/tracking.ts` (`TrackingStore.takeLease`, `Artifact.attempt`
semantics). `packages/tracking/src/keys.ts`, `apps/api/schema.graphql`, `packages/db/schema`,
`packages/grammar/schema` and `packages/mapping-sdk/index.d.ts` do not change.
Blocks: the attempt cap in WP-709 (PR #346, review round 2, item 5) and WP-709b turning the path on.
Spec refs: section 7 (Artifact item: `attempt`), section 8 REQ-ENG-003, the section 8 retry rule;
CR-035 (queued sweep); CR-044; Q-800.

## Decision
Approved by the spec owner (Clancy) on 2026-12-26.

## Problem
Q-800 (revised 2026-12-26) keeps the queued sweep as the retry path of a failed `large` task, but
caps it: the attempts of a large job are counted on the file's tracking item, version-checked, and
after N attempts the file fails with a typed error. Without a cap each sweep retry is a fresh SQS
message with receive count 1, so `ATTEMPT_LIMIT` never trips and a file that always fails starts a
new Fargate task about every 30 minutes for ever.

The artifact item already has a non-key `attempt` attribute (section 7, `Artifact.attempt`), always
0 today, but no `TrackingStore` method writes it: `takeLease`, `transitionStatus`, `completeStage`
and `ArtifactFields` cannot set it. Any version-checked write of a count on the item therefore needs
a port change. Events (`appendEvents`) could count attempts without one, but they are separate items
and not version-checked, which the decision rules out.

## Proposed changes

### 1. `packages/ports/src/tracking.ts`
```ts
takeLease(
  tenantId: string,
  id: string,
  expect: { stage: Stage; countAttempt?: boolean },
  leaseSeconds: number,
): Promise<Artifact | null>;
```
With `countAttempt: true` the same conditional update also adds 1 to `attempt`, and the returned
artifact carries the new count. The take is already conditional and increments `version`, so two
holders never count the same attempt. Without it nothing changes. Document on `Artifact.attempt`:
"Lease takes counted with `countAttempt` at the current stage; 0 after a stage change
(`completeStage` with `stage`) and after `error -> queued` (operator retry)."

### 2. Engine (WP-709, not frozen)
- The `large` handler takes its lease with `countAttempt: true`.
- `LARGE_ATTEMPT_LIMIT` (default 3, engine dep `largeAttemptLimit`, worker env
  `SPUR_LARGE_ATTEMPT_LIMIT`). 3 matches the spirit of the queues' `maxReceiveCount` and of
  `ATTEMPT_LIMIT` while bounding the cost of a file that always fails to 3 Fargate tasks.
- A stage on the last counted attempt gets `lastAttempt: true`, so a retryable failure ends in
  `error` with its own code (for example `CHANNEL_UNREACHABLE`), like any other failure.
- A take whose count is already above the limit (earlier tasks died: out of memory, task timeout)
  does not run the stage and fails the file with `INTERNAL`, details `{ attempts }`.
- A planned requeue (deliver backoff) on `large` starts another task, so it counts like any other
  attempt; the cap counts tasks, which is what it bounds.

### 3. Contract tests (`packages/ports/contract/tracking.ts`)
Count on take, no count without the flag, reset on stage change and on operator retry, one count
per take under a race.

## Alternatives
- Count with events (`LARGE_ATTEMPT` events on the artifact): no port change, but not on the item
  and not version-checked.
- Step Functions with `ecs:runTask.sync` and retries (the reviewer's suggestion): rejected by the
  spec owner in favour of the capped sweep.
