# @spur/adapters-local

Adapters for the ports that need no cloud service: memory stores, a folder blob store, node-cron
schedules, an env-file secret store, static and OIDC token verifiers and the system clock.

## Adapter set

`createAdapters(runtime, process.env, options)` builds the adapter set of `SPUR_RUNTIME`
(REQ-ARC-002). `memory` builds every port in memory, with the QuickJS sandbox as `scripts`.
`local` throws and points to `createLocalStackAdapters` in `@spur/adapters-aws`, because its
adapters need the AWS SDK; `aws` throws until WP-604.

| Option | Use |
| --- | --- |
| `logger` | Structured logger for the queue and secrets; silent by default. |
| `onTrackingChange` | `memory` only: receives the changes of the set's own tracking store, called without awaiting (section 4 local topology). |

Building the set makes no tracking change, so `onTrackingChange` can close over an in-process
indexer built afterwards from the set's `search` and `clock`:

```ts
let indexer: InProcessIndexer | undefined;
const adapters = createAdapters('memory', process.env, {
  logger,
  onTrackingChange: (records) => void indexer?.(records),
});
indexer = createInProcessIndexer({ search: adapters.search, clock: adapters.clock, metrics, logger });
```
