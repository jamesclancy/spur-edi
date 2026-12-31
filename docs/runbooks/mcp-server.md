# The hosted MCP server

`spur:alarm-id` = `mcp-server`. Alarms `spur-<env>-mcp-server-error-rate`,
`spur-<env>-mcp-server-5xx` and `spur-<env>-mcp-server-throttles`, created only when the
environment's config sets `mcp.enabled` (WP-820, Q-956; off by default). Each alarm's description
links its section below.

## What it means

The hosted MCP server (`apps/mcp`, WP-819) lets AI assistants call Spur over streamable HTTP with
an OAuth access token of the MCP app client. It runs as the function `spur-<env>-mcp` behind the
regional REST API `spur-<env>-mcp`, stage `live`, on `https://<mcp.domainName>/mcp`, with its own
web ACL `spur-<env>-mcp` (a per-IP rate rule and the AWS managed common rule set). The function
holds no AWS data access: every tool call is a GraphQL request to the public API
(`https://<domains.api>`) with the caller's own token, so the API's auth, role checks, rate limits
and audit apply. Sessions live in one instance's memory; a request that reaches another instance
gets 404 and the client starts a new session, which is normal.

Its log lines are JSON with `event` (`token`, `session`, `request`, `tool_call`), `outcome` and
`reason`, never a token, an `Authorization` header, a session id or payload content.

## First checks

- Dashboard `spur-<env>`: the Lambda panels include `spur-<env>-mcp`.
- The function's refusals, by reason, in Logs Insights on `/aws/lambda/spur-<env>-mcp`:
  `fields @timestamp, event, outcome, reason | filter outcome != "started"`
  `| stats count() by event, reason`
- Crashes and timeouts: `filter @type = "REPORT" | stats max(@duration), count() by bin(5m)`, and
  `filter level = "error" or @message like /Task timed out/`.
- The API side of the same calls: the API's logs and the audit log (`mcp.tool_call` entries, by
  `tenantId` and the call id), and the X-Ray trace (`traceId`) of a slow call.
- The web ACL's sampled requests and the `McpPerIp` and `McpAwsCommonRuleSet` metrics, for traffic
  WAF blocked before it reached the function.
- Smoke test, as the deploy runs it: `SPUR_ENV=<env> node infra/cdk/bin/mcp-smoke.ts`.

## Likely causes

- The API is down or slow: the server answers what the API answers; see the API's alarms first.
- The identity provider's keys cannot be read (`reason` `keys`, answered 503).
- A deploy regression in `apps/mcp` (errors from one time on).
- A burst from one assistant platform: many users behind few IP addresses reach the per-IP rule
  or the stage throttling.

## Actions

- API or identity provider outage: follow that alarm; the MCP server recovers with it.
- A regression: roll back (docs/runbooks/deploy.md).
- To take the hosted server off quickly, set `mcp.enabled` to false and deploy; the stdio server
  and every other client are unaffected.

## Escalate

When the server stays unavailable for 30 minutes, or the refusals show token checks failing for
every caller (a possible identity provider or configuration problem).

## Alarms

### mcp-server-error-rate

More than 5% of the function's invocations failed over 15 minutes (`Errors / Invocations` of
`spur-<env>-mcp`). A failed invocation is an unhandled error or a timeout, not a refused request:
401, 403 and 429 answers are successful invocations. Check the crash and timeout queries above; a
timeout at 29 seconds usually means the API did not answer in time.

### mcp-server-5xx

The route answered 5xx at least 5 times in one period (`5XXError` of the REST API
`spur-<env>-mcp`, stage `live`). These are the function's own 503 answers (the API or the identity
provider unreachable, too many open sessions), its failures (502), and API Gateway's integration
timeouts (504). Count the function's `reason` values to tell them apart.

### mcp-server-throttles

Lambda throttled the function (`Throttles` of `spur-<env>-mcp`): the account's concurrency is
used up, by this function or by others. Check the account's concurrent executions; the MCP
function has no reserved concurrency, so a busy pipeline can starve it and the reverse. Raise the
account limit or lower `mcp.throttle` so API Gateway refuses the excess with 429 first.
