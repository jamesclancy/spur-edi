# Channel polls are failing

`spur:alarm-id` = `channel-poll-failures`. Alarm `spur-<env>-channel-poll-failures`. Fires when
`ChannelPollFailures` sums to 3 or more within `observability.channelPollWindowSeconds` (default
one hour, REQ-CH-011).

## What it means

Polls of inbound channels failed. The metric has a `channelType` dimension but no channel id (the
id would make it high in cardinality), so three failures of any channels raise the alarm, which
is earlier than REQ-CH-011's three consecutive failures of one channel (Q-810). The console
shows each channel's health and last success.

## First checks

- Metrics Insights: `SELECT SUM(ChannelPollFailures) FROM "Spur" GROUP BY channelType`.
- Logs Insights on `/aws/lambda/spur-<env>-poll-channel`:
  `fields @timestamp, tenantId, runId, channelId, errorCode, consecutiveFailures, traceId`
  `| filter message = "channel.poll.failed" | stats max(consecutiveFailures) by tenantId, channelId, errorCode`

Polls that never start raise no `ChannelPollFailures`. If a channel has a schedule but no runs, look
for `housekeeping.schedules_failed` in `/aws/lambda/spur-<env>-housekeeping`: some of the tenant's
schedules could not be applied. `channelIds` names up to ten of the channels and `failedChannels`
counts them; without these fields, the sync failed elsewhere, such as reading the configuration or
the tracking table. Housekeeping tries again every 15 minutes until they are applied.

## Likely causes

- A partner server is down, moved, or rotated its host key (one channel, `CHANNEL_*` codes).
- Credentials expired in the channel's secret (`spur/<env>/channels/...`).
- Partners changed their allowlist and dropped the NAT addresses (`EgressAddresses`).
- The channel subnets lost egress (every channel at once).

## Actions

- One channel: tell the tenant; they fix the partner settings and use the connection test.
- Every channel: check the NAT gateways and the channel network ACL.

## Escalate

When every channel type fails at once, or the NAT gateways are unhealthy.
