# CR-088: `SecretStore.delete`

Raised by: Planner (P8), from the P7 backlog entry "a CR for `SecretStore.delete` (Q-805)" and the P8 backlog entries 3 and 6 · Date: 2026-12-28 · Status: approved
Frozen contracts: `packages/ports/src/secrets.ts`. No other frozen file changes.
Blocks: WP-802; through it WP-811 (webhook signing secrets) and the secret clean-up in WP-712's alert rules.
Spec refs: section 4 (`SecretStore`); REQ-SEC-003; REQ-CH-004; CR-042 (`setAlertRules` "drops the secrets of removed rules"); Q-805

## Problem
`SecretStore` has only `get` and `put`. Secrets that lose their owner stay in Secrets Manager for ever:
the webhook URL of a removed alert rule (CR-042), and in P8 the signing secrets of deleted webhook
subscriptions and the old secret after a rotation. Each one costs money and is a credential that
nothing uses but that still works.

## Proposed changes

### `packages/ports/src/secrets.ts`
```ts
export interface SecretStore {
  /** Unknown ref: SpurError NOT_FOUND. */
  get(ref: string): Promise<Record<string, string>>;
  put(ref: string, value: Record<string, string>): Promise<string>; // returns ref
  /**
   * Removes the secret. Deleting an unknown ref is a no-op, so retries are safe. Afterwards `get`
   * answers NOT_FOUND. Under `aws` the secret is scheduled for deletion with the shortest recovery
   * window Secrets Manager allows and is unreadable at once.
   */
  delete(ref: string): Promise<void>;
}
```
The port contract suite gains cases: delete then get is NOT_FOUND; delete twice is fine; delete of an
unknown ref is fine; a ref of another tenant cannot be deleted (adapters already scope refs by tenant).

### Not frozen
Memory, env (local) and Secrets Manager adapters implement it; `setAlertRules` deletes the secrets of
removed rules; webhook subscriptions use it (CR-092).

## Options
- **A. `delete` on the port (this CR).**
- **B. Leave secrets in place and overwrite them with an empty value.** Keeps cost and the resource.

## Recommendation
Option A.

## Frozen contracts
`packages/ports/src/secrets.ts` only.

## Compatibility
Adding a method to an interface breaks implementers outside the repo; there are none. Every adapter in
the repo is updated in the same work package.

## Open points for the spec owner
1. **Recovery window under `aws`.** Suggested: the shortest Secrets Manager allows (7 days), with the
   secret unreadable at once; force-delete without recovery is not used.
2. **Channel secrets.** Archiving a channel (CR-087) keeps its secret so a restore works. Suggested: no
   automatic channel secret deletion in P8.

## Decision
Approved by the spec owner on 2026-12-28, as written: option A, with the 7-day Secrets Manager recovery window (secret unreadable at once, no force delete), and channel secrets kept when a channel is archived (no automatic channel secret deletion in P8).
