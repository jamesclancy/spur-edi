# The error rate is over 5%

`spur:alarm-id` = `error-rate`. Alarm `spur-<env>-error-rate`.

## What it means

Over the last 15 minutes, more than 5% of the work failed. The formula (metric math over Metrics
Insights queries, SPEC-Q-810):

    error rate (%) = 100 * Errors / (FilesReceived + DocumentsParsed)

each the `SUM` over every dimension set of the `Spur` namespace in one 900-second period. `Errors`
counts receive, parse, translate, envelope and deliver failures by `Code`; the denominator is the
work that could fail. With no traffic there is no data point and the alarm stays OK.

## First checks

- Dashboard: `Errors` beside `FilesReceived` and `DocumentsParsed`.
- Which code: CloudWatch Metrics Insights
  `SELECT SUM(Errors) FROM "Spur" GROUP BY Code, Stage ORDER BY SUM() DESC`.
- Which tenants: Logs Insights on the stage functions:
  `fields tenantId, runId, artifactId, stage, code, traceId | filter message = "stage.failed"`
  `| stats count() by tenantId, code`

## Likely causes

- One tenant's mapping or partner config broke (one `tenantId`, a `MAPPING_*` or `VALIDATION`
  code): a tenant issue, not an outage.
- A partner sends malformed files (parse codes for one channel).
- A deploy regression (every tenant, from one time on).
- A dependency outage (`INTERNAL`, `UNAVAILABLE`).

## Actions

- Tenant config problems: tell the tenant; their errors are visible in the console.
- A regression: roll back, then `retryArtifacts` for the failed artifacts.
- Dependencies: see the dependency's own alarm.

## Escalate

When errors span several tenants or the rate stays above 5% for an hour.
