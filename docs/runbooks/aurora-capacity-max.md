# Aurora is at its maximum capacity

`spur:alarm-id` = `aurora-capacity-max`. Alarm `spur-<env>-aurora-capacity-max`. Fires when
`ServerlessDatabaseCapacity` of `spur-<env>-db` reaches `database.maxCapacity` ACUs from the
environment config.

## What it means

The cluster cannot scale further. Queries slow down and the API and config compilation may time out.

## First checks

- Dashboard: "Aurora capacity and connections" (`ACUUtilization`, `DatabaseConnections`).
- Performance Insights for the top SQL and waits.
- Logs Insights on `/aws/lambda/spur-<env>-api`: `fields @timestamp, message, code, tenantId,
  traceId | filter code = "TIMEOUT" or code = "UNAVAILABLE" | stats count() by tenantId`

## Likely causes

- A heavy or unindexed query (often a new release).
- Many API instances opening connections at once; RDS Proxy pools them.
- Load that has outgrown the configured maximum.

## Actions

- Raise `database.maxCapacity` in `infra/cdk/src/config/<env>.ts` and deploy.
- Fix or roll back a slow query found in Performance Insights.

## Escalate

When raising the maximum does not help, or the writer fails over.
