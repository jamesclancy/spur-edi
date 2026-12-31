# HTTP

`http-in` lets a partner post files to Spur; `http-out` posts files to a partner's URL.

## http-in {#http-in}

Inbound, pushed. Use `http-in` for a partner or an internal system that can make an HTTPS request:
web shops, marketplaces and integration platforms often prefer it to file transfer. Settings:
[inbound](../reference/channels/http-in.md#http-in-in),
[secrets](../reference/channels/http-in.md#http-in-secrets).

### The request

The partner sends the file as the raw body of `POST /inbound/<tenant-id>/<channel-id>`, where both
path segments are ids (UUIDs) that the console shows for the channel. The file name comes from a
`filename` query parameter or the `Content-Disposition` header; without either, the file is named
by its artifact id. Spur stores the body before it answers, and answers `202 Accepted` with the
id of the stored file:

```sh
curl -X POST "https://edi.example.com/inbound/<tenant-id>/<channel-id>?filename=orders-4711.csv" \
  -H "x-spur-api-key: example-api-key-not-real" \
  -H "Content-Type: text/csv" \
  -H "Idempotency-Key: orders-4711" \
  --data-binary @orders-4711.csv
```

```json
{ "artifactId": "0f8e4c1a-5b2d-5c3e-9a7f-1d2e3f4a5b6c" }
```

Other answers carry `{"error": {"code": ..., "message": ...}}`:

| Status | Code | When |
| --- | --- | --- |
| `400` | `CHANNEL_REJECTED` | The `Idempotency-Key` header is malformed. |
| `401` | `CHANNEL_AUTH` | The API key, signature or client certificate is missing or wrong. |
| `404` | `NOT_FOUND` | No active `http-in` channel has these ids. |
| `405` | | The method is not `POST`. |
| `409` | `CONFLICT` | The `Idempotency-Key` was used before with a different body. |
| `413` | `FILE_TOO_LARGE` | The body is larger than `maxBodyBytes` (at most 50 MB). |
| `415` | `CHANNEL_REJECTED` | The content type is not in `allowedContentTypes`. |
| `503` | `INTERNAL` | The body could not be stored; the partner should retry. |

### Authentication

[`auth`](../reference/channels/http-in.md#http-in-in-auth) chooses how a caller proves who it is:

- `apiKey`: the caller sends the channel's API key in the `x-spur-api-key` header.
- `hmac`: the caller signs each request. `x-spur-timestamp` holds the Unix time in seconds, and
  `x-spur-signature` holds `sha256=` followed by the hex HMAC-SHA256 of the timestamp, a `.` and
  the raw body, keyed with the channel's HMAC key. A timestamp more than 5 minutes from Spur's
  clock is refused, so a captured request cannot be replayed later.

```sh
TS=$(date +%s)
SIG=$( { printf '%s.' "$TS"; cat orders-4711.csv; } \
  | openssl dgst -sha256 -hmac "$SPUR_HMAC_KEY" -hex | sed 's/^.* //')
curl -X POST "https://edi.example.com/inbound/<tenant-id>/<channel-id>" \
  -H "x-spur-timestamp: $TS" -H "x-spur-signature: sha256=$SIG" \
  --data-binary @orders-4711.csv
```

Either can be combined with mutual TLS: with [`mtls`](../reference/channels/http-in.md#http-in-in-mtls)
set, the request must come through the deployment's mutual TLS custom domain with a client
certificate whose verified identity is in `allowedIdentities`. A request to the ordinary domain is
then refused with `401`.

### Idempotency-Key

A partner that retries after a timeout should send an `Idempotency-Key` header (printable ASCII,
at most 255 characters). A repeat with the same key and the same body gets `202` with the same
artifact id and stores nothing new; the same key with a different body gets `409`. Without the
header every request stores a new file, and the channel's [duplicate policy](index.md#duplicates)
applies.

### Secrets

An Admin sets `apiKey` for `auth: "apiKey"` or `hmacKey` for `auth: "hmac"`, and gives the value to
the partner over a channel you trust. A channel whose secret is not set refuses every request with
`401`.

```json http-in in
{
  "auth": "hmac",
  "allowedContentTypes": ["text/csv", "application/edifact"],
  "maxBodyBytes": 10485760,
  "duplicatePolicy": "skip"
}
```

### Local twin

Under runtime `local` the API server takes the same route on `http://localhost:4000/inbound/...`.
The partner simulator's FlatFile Inc persona posts CSV orders to it with the API key
`dev-only-flatfile-api-key`.

### Under runtime aws

The route is served by API Gateway and the `inbound-http` function, behind CloudFront and AWS WAF.
WAF limits the request rate per tenant and channel path, so one channel cannot starve the others,
and per client address.

## http-out {#http-out}

Outbound, sent in one step. Use `http-out` for a partner that takes files as an HTTPS `POST` or
`PUT`. Settings: [outbound](../reference/channels/http-out.md#http-out-out),
[secrets](../reference/channels/http-out.md#http-out-secrets).

### Typical setups

`url` is where each file goes, `method` is `POST` (default) or `PUT`, `contentType` the
`Content-Type` header, and `headers` any extra headers. A response whose status is in
[`successCodes`](../reference/channels/http-out.md#http-out-out-successCodes) (200 to 299 when
unset) counts as delivered. A connection error, a `429` or a `5xx` is retried up to `maxRetries`
times, `retryDelaySeconds` apart; each response may take up to `timeoutSeconds`. Redirects are not
followed: a `3xx` is judged by `successCodes` like any other status.

A partner that answers with a synchronous acknowledgement can have it stored: with
`storeResponse` on, the response body is received as a file on the inbound channel named by
`responseChannelId`.

```json http-out out
{
  "url": "https://api.partner.example/edi/orders",
  "contentType": "application/edifact",
  "auth": {
    "kind": "oauth2ClientCredentials",
    "authUrl": "https://login.partner.example/oauth2/token",
    "scopes": ["edi.write"]
  },
  "successCodes": [200, 201, 202],
  "testProbe": "token"
}
```

### Authentication

[`auth`](../reference/channels/http-out.md#http-out-out-auth) is one of:

- `none`.
- `basic`: the `username` and `password` secrets.
- `bearer`: the `token` secret, sent as `Authorization: Bearer`.
- `oauth2ClientCredentials`: Spur fetches a token from `authUrl` with the `clientId` and
  `clientSecret` secrets and the configured scopes, caches it until it expires, and sends it as a
  bearer token.

`Authorization` and other credential headers cannot be set through `headers`; credentials live
only in secret fields.

### The https rule

Under runtime `aws`, `url` and `authUrl` must be `https`. An `http://` URL is refused when the
channel is saved, and a channel saved before the rule applied is refused with `CONFIG_INVALID`
before any connection. Neither URL may carry credentials. The token request is checked against
the destination policy like the delivery itself.

### Connection test

[`testProbe`](../reference/channels/http-out.md#http-out-out-testProbe) chooses what the test
sends: a `HEAD` (default) or `OPTIONS` request to `url`, or, with OAuth2, only a token fetch.

### Secrets

An Admin sets the secrets of the chosen `auth`: `username` and `password`, or `token`, or
`clientId` and `clientSecret`.

### Local twin

The partner simulator (`localhost:4980`) records what it receives: FlatFile Inc's webhook path,
and any `POST` or `PUT` under `/capture/`. Under runtime `local` an `http://` URL is allowed.

```json http-out out
{
  "url": "http://localhost:4980/capture/orders",
  "method": "PUT"
}
```

### Under runtime aws

Requests leave through the NAT gateways, so the partner sees the egress addresses listed on the
Channels screen. The [destination policy](index.md#destinations) applies to the delivery and to
the token request.
