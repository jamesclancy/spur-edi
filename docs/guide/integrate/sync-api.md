# Synchronous validate and translate API

Two REST endpoints answer in the same request: send a document, get back its validation issues or
its translated output. A web shop can check an order before it submits it; a CI job can check that
a mapping still turns a sample into the expected output.

- `POST /sync/{tenant}/validate` parses the body with a grammar and returns the issues.
- `POST /sync/{tenant}/translate` runs the body through a route, as the route's dry run does, and
  returns the outputs or the issues.

Neither call creates anything in Spur, and translate outputs are previews, not files to send to a
partner (see [nothing is tracked or stored](#nothing-is-tracked-or-stored)). To process documents
for real, send them to an inbound channel such as [HTTP](../channels/http.md).

The examples use the invented CSV order `acme_order_v1` from the
[mapping cookbook](../mappings/recipes/header-and-lines/index.md), a tenant whose slug is `acme`,
and the API at `https://api.example.com`.

## Authenticate

Send an API key or a user's bearer token, as for the GraphQL API:

- `Authorization: Bearer spur_EXAMPLE_not_a_real_key`, or the key in an `X-Api-Key` header;
- `Authorization: Bearer <token>` with a user's access token from sign-in.

The tenant comes from the key or the user and must match `{tenant}` in the path, by slug or id. A
tenant the caller is not a member of answers `404`, as if it did not exist. Admins create API keys
under **Admin > API keys**; give the key the lowest role that the calls need (see
[roles](#roles)).

## Validate a document

`?grammar=` names the grammar by message type. `&version=` picks a published version; without it
the newest is used, the tenant's own before a shared one. The body is the document, as raw bytes.

```sh
curl -sS -X POST "https://api.example.com/sync/acme/validate?grammar=acme_order_v1" \
  -H "Authorization: Bearer spur_EXAMPLE_not_a_real_key" \
  --data-binary @order.csv
```

with `order.csv` holding:

```text
HDR,PO-1001,20261221,Corner Shop|Springfield
LIN,1,WIDGET-9,4,12.50
LIN,2,GADGET-3,10,3.20
```

## Translate a document

`?route=` names the route by code. `&channel=` names one of the route's inbound channels by code;
without it the route's first inbound leg is used. Spur finds the partners, the translation rule
and the published mapping as it would for a document arriving on that leg.

```sh
curl -sS -X POST "https://api.example.com/sync/acme/translate?route=acme-orders-in&channel=acme-http-in" \
  -H "Authorization: Bearer spur_EXAMPLE_not_a_real_key" \
  --data-binary @order.csv
```

## The validate answer

A `200` answer has `ok` (no issue of severity `error`, and at least one document), the number of
`documents` found and the `issues`:

```json
{
  "ok": true,
  "documents": 1,
  "issues": []
}
```

An invalid body still answers `200`, with `ok` false. Each issue has a code from the
[error reference](../reference/errors.md), a severity, a message that never quotes field values,
and where it was found: record, node path, field, segment or line number (from 1) and byte offset
(from 0). A position Spur cannot know is `null`.

```json
{
  "ok": false,
  "documents": 1,
  "issues": [
    {
      "code": "FIELD_INVALID",
      "severity": "error",
      "message": "The field does not match its format",
      "recordId": "HDR",
      "path": "ORDER/HDR",
      "field": "orderDate",
      "segment": 1,
      "byteOffset": 12
    }
  ]
}
```

## The translate answer

The translate answer adds `outputs` and `placeholders`. Each output is one file the route would
send: its editype, message type, content type, and `body`, the whole file as text (`encoding`
`utf8`) or, for bytes that are not UTF-8 text, as base64 (`encoding` `base64`). `placeholders` is
always true; [nothing is tracked or stored](#nothing-is-tracked-or-stored) explains why.

```json
{
  "ok": true,
  "documents": 1,
  "issues": [],
  "outputs": [
    {
      "editype": "json",
      "messageType": "acme_order_v1",
      "contentType": "application/json",
      "encoding": "utf8",
      "body": "{\"header\":{\"orderNumber\":\"PO-1001\",\"orderDate\":\"2026-12-21\",\"buyer\":{\"id\":\"CORNER\",\"name\":\"Corner Shop\"}},\"lines\":[{\"lineNumber\":1,\"item\":\"WIDGET-9\",\"quantity\":4},{\"lineNumber\":2,\"item\":\"GADGET-3\",\"quantity\":10}]}"
    }
  ],
  "placeholders": true
}
```

When the body fails, the answer is `200` with `ok` false, the issues and no outputs. A mapping
failure appears as an issue with its code, such as
[`MAPPING_FAILED`](../reference/errors.md#MAPPING_FAILED). A call that runs past the time limit
answers the same way, with one [`MAPPING_TIMEOUT`](../reference/errors.md#MAPPING_TIMEOUT) issue.

## Limits

| Limit | Value |
| --- | --- |
| Request body, at most | 1 MiB (1,048,576 bytes) |
| Time for the whole call | 10 seconds |
| Outputs returned, at most | 10 |
| Output bytes in one answer, at most | 3 MiB (3,145,728 bytes) |
| Calls per minute, per API key or per user and tenant (default) | 60 |

A mapping also runs within its usual memory and CPU limits, listed in the
[mapping cookbook](../mappings/index.md). The calls-per-minute limit is a deployment setting
(`SPUR_RATE_LIMIT_SYNC_PER_MINUTE`); the value above is its default. Synchronous calls are counted
apart from GraphQL requests, in fixed one-minute windows.

## Roles

| Endpoint | Admin | Developer | Operator | Viewer |
| --- | --- | --- | --- | --- |
| validate | Yes | Yes | Yes | Yes |
| translate | Yes | Yes | Yes | No |

An API key acts with the lower of its role and its creator's current role. A membership limited to
some partners cannot use either endpoint. A caller connected through the MCP server can use
translate only when an Admin has turned on MCP payload access for the tenant.

## Nothing is tracked or stored

Both calls run on the dry-run path, over stores made for the call and thrown away after it. They
create no artifact and no run, move no counter, write no mapping state, and keep no copy of the
body or the outputs. The documents do not appear in the console's lists or in search.

Because counters and mapping state start empty for every call, control numbers and counter values
in the outputs are placeholders. Envelope passwords are placeholders too: wherever an envelope
profile refers to a stored secret, such as the passwords an EDIFACT envelope profile puts in the
interchange header, the output holds the text `PLACEHOLDER`, never the stored value. The answer
says so with `placeholders: true`. Use the outputs to check and preview; never send them to a
partner.

Each call is counted in the rate limit and in the `SyncCalls` and `SyncDurationMs` metrics, and
writes one log line with the tenant, the kind of caller (`user` or `api-key`), the endpoint, the
outcome, the status and the duration. The line never names the user or key and never holds the body.
Synchronous calls write no audit row, so the audit log does not show who called them; if you need
that record, use one API key per calling system and keep your own log of its calls.

## Errors

Errors other than issues in the body answer with a JSON body holding `code` and `message`, and
sometimes `field` or `reason`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `FIELD_INVALID` | A query parameter is missing or invalid (`field` names it), or two editypes have a grammar of the message type. |
| 400 | [`NOT_FOUND`](../reference/errors.md#NOT_FOUND) | No published grammar, route or inbound channel has that code; `field` says which. |
| 401 | `UNAUTHENTICATED` | No credentials, or credentials that are not valid. |
| 403 | `FORBIDDEN` | The role does not allow the call, the membership is limited to partners, MFA is required (`reason` `MFA_REQUIRED`), or MCP payload access is off. |
| 404 | `NOT_FOUND` | Another tenant's slug, or a path that is not one of the two endpoints. |
| 405 | `METHOD_NOT_ALLOWED` | A method other than POST. |
| 413 | [`FILE_TOO_LARGE`](../reference/errors.md#FILE_TOO_LARGE) | The body is larger than 1 MiB. |
| 422 | `TOO_MANY_OUTPUTS` | The body gives more than 10 outputs; none is returned. |
| 422 | `OUTPUTS_TOO_LARGE` | The outputs together are larger than 3 MiB. |
| 429 | `RATE_LIMITED` | Too many calls in this minute. |
| 500 | `INTERNAL` | An unexpected error; retry, and report it if it persists. |

Over the rate limit the answer is `429` with a `Retry-After` header and a `retryAfterSeconds`
field, both the seconds until the next one-minute window. Wait that long before you call again.

```json
{
  "code": "RATE_LIMITED",
  "message": "Too many requests; try again later",
  "retryAfterSeconds": 23
}
```

```json
{
  "code": "FIELD_INVALID",
  "message": "The query parameter route is missing or invalid",
  "field": "route"
}
```
