# Acknowledgements are overdue

`spur:alarm-id` = `ack-overdue`. Alarm `spur-<env>-ack-overdue`. Fires on any `AckOverdue` above
zero.

## What it means

The 15-minute housekeeping sweep found sent interchanges whose expected acknowledgement (997, 999,
CONTRL, MDN) did not arrive by `ackDueAt` and marked them `overdue` (CR-034).

## First checks

- Logs Insights on `/aws/lambda/spur-<env>-housekeeping`:
  `fields @timestamp, message, tenantId, runId, traceId | filter message like /housekeeping/`
- In the console, the tenant's overdue acknowledgements list (`ACK_OVERDUE` events) shows the
  partners and interchanges.
- Check inbound polls for the partner (`channel-poll-failures`); acks arrive as inbound files.

## Likely causes

- The partner did not send the acknowledgement (most often).
- The ack arrived but failed to parse or match (look for errors with the partner's tenant).
- The inbound channel that carries acks is failing or paused.

## Actions

- Tell the tenant: they follow up with the partner or resend (`resendArtifacts`).
- Fix inbound polling if the acks are stuck on the partner's side of a failing channel.

## Escalate

When overdue acks appear for many partners at once, which points to inbound or matching, not to
partners.
