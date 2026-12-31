# Event webhooks

Event webhooks tell your own systems what happens to documents, so they do not have to poll Spur.
When a document is received, translated, sent, acknowledged or fails, Spur sends a signed HTTPS
POST to a URL you choose. The request carries metadata only: ids, partner codes, message type,
references, state and error code. It never carries the document's content or a secret.

This page is for the developer who writes the receiver. It covers setting up a subscription, the
events and their fields, the request and its signatures, verifying a delivery, what the receiver
must answer, retries, the destination rules and test events. Error codes link to the generated
[error reference](../reference/errors.md).

## Set up a subscription

Subscriptions belong to the tenant, and only an Admin can manage them. In the console they are
under **Admin > Webhooks**:

1. Choose **Add subscription**. Give it a name, choose the events it gets, and optionally limit it
   to some partners and message types; nothing chosen means every partner and every message type.
   Tick **Include test documents** only if the receiver should also hear about documents marked as
   tests; by default they are skipped. Save.
2. Choose **Set URL** and enter the receiver's URL, such as `https://hooks.example.com/spur`. The
   URL is stored with the secrets in the secret store and is never shown again; **Replace URL**
   stores a new one.
3. Choose **Rotate secret**. The first rotation creates the subscription's signing secret: 32
   random bytes, written as text. The secret is shown once, in a dialog, like an API key. Copy it
   into your receiver's own secret store at once; Spur cannot show it again.

Nothing is delivered until the subscription has a URL and a secret. **Deactivate** stops
deliveries until you choose **Activate**, and events in between are not sent; **Delete** removes the subscription, its URL and its secrets, and events stop at once.

The same steps exist in the GraphQL API for automation: `upsertWebhookSubscription`,
`setWebhookUrl`, `rotateWebhookSecret` (its answer's `secret` field is the only place the secret
appears), `deleteWebhookSubscription` and `sendTestWebhook`.

### Rotating the secret

**Rotate secret** creates a new secret and shows it once. For the next 24 hours Spur signs every
request with both the new and the old secret, so your receiver keeps working while you deploy the
new secret. After 24 hours only the new secret signs. While a rotation runs, the subscription row
shows until when the old secret signs. Rotating again inside the window replaces only the newest
secret; the oldest one still stops at the end of the first window.

## Event types

| Event | Sent when |
| --- | --- |
| `received` | Spur received a document from a channel. |
| `translated` | A mapping translated the document. |
| `sent` | The document's file was delivered through an outbound channel. |
| `acknowledged` | The partner's acknowledgement for the document arrived. |
| `failed` | Processing stopped with an error; `errorCode` says which. |

## Event fields

Every event has the fields below and nothing else. Optional fields are left out when they have no
value; none of them ever holds payload content, a file name or an error message.

| Field | Meaning |
| --- | --- |
| `id` | The event's id. Delivering the same change again gives the same id: use it to drop repeats. |
| `type` | One of the event types above. |
| `at` | When the change happened, an ISO 8601 time in UTC. |
| `artifactId` | The document or file in Spur; open it in the console to see its trace. |
| `kind` | `document` or `file`. |
| `direction` | `in` or `out`. |
| `fromPartner` | The sending partner's code, when known. |
| `toPartner` | The receiving partner's code, when known. |
| `messageType` | The message type, when known. |
| `businessRef` | The business reference a mapping set, such as an order number. |
| `controlRef` | The control reference from the envelope. |
| `stage` | Where the document is: `received`, `parsed`, `translated`, `enveloped` or `sent`. |
| `status` | `queued`, `processing`, `ok`, `error`, `discarded` or `superseded`. |
| `ackState` | `none`, `expected`, `accepted`, `partial`, `rejected` or `overdue`. |
| `errorCode` | On `failed` events, the typed code, such as [`FIELD_INVALID`](../reference/errors.md#FIELD_INVALID). Never the message. |
| `test` | True for documents marked as tests and for test events. |

## The request

Spur batches events: one request carries up to 200 events of one subscription. Every request is an
HTTPS POST with a JSON body and three signing headers:

- `Spur-Webhook-Id`: the delivery's id. Every retry of the same delivery carries the same id.
- `Spur-Webhook-Timestamp`: when this attempt was signed, in Unix seconds.
- `Spur-Webhook-Signature`: `v1=` and the hex HMAC-SHA256 of `<id>.<timestamp>.<body>`, keyed with
  the signing secret. During a rotation the header carries two values, newest first, separated by
  a comma and a space.

This example request was signed during a rotation. The new secret is `EXAMPLE-new-secret-not-real`
and the old one is `EXAMPLE-old-secret-not-real`; real secrets are random. The body is shown on one
line, exactly as signed.

```http
POST /spur HTTP/1.1
Host: hooks.example.com
Content-Type: application/json
Spur-Webhook-Id: 801d95db-2919-5a58-be67-c21ed308a7a5
Spur-Webhook-Timestamp: 1767225600
Spur-Webhook-Signature: v1=a665cd7000502bbf089f8381256c7a719eb738ddada6661efef7c36aed077e68, v1=3cc375335c425de5bd6b204e57bcdf7d1d47e8334466bebcb3b12676ddf5036a

{"version":1,"events":[{"id":"755a4e69-6b5e-508e-bc91-515e653e5229","type":"translated","at":"2025-12-31T23:59:41.250Z","artifactId":"01941f0a-6b2c-7d3e-8f41-5a6b7c8d9e01","kind":"document","direction":"in","fromPartner":"ACME-RETAIL","toPartner":"NORTHWIND","messageType":"acme_order_v1","businessRef":"PO-1001","controlRef":"000000417","stage":"translated","status":"ok","ackState":"none","test":false},{"id":"0c9517d2-48f4-5ca5-8a83-b4649a6876be","type":"failed","at":"2025-12-31T23:59:52.008Z","artifactId":"01941f0a-7c3d-7e4f-9a52-6b7c8d9e0f12","kind":"document","direction":"in","fromPartner":"ACME-RETAIL","toPartner":"NORTHWIND","messageType":"acme_order_v1","controlRef":"000000418","stage":"parsed","status":"error","ackState":"none","errorCode":"FIELD_INVALID","test":false}]}
```

## The request body

The same body, formatted. `version` is 1; `events` is the batch. The second event is a failure
with its error code.

```json
{
  "version": 1,
  "events": [
    {
      "id": "755a4e69-6b5e-508e-bc91-515e653e5229",
      "type": "translated",
      "at": "2025-12-31T23:59:41.250Z",
      "artifactId": "01941f0a-6b2c-7d3e-8f41-5a6b7c8d9e01",
      "kind": "document",
      "direction": "in",
      "fromPartner": "ACME-RETAIL",
      "toPartner": "NORTHWIND",
      "messageType": "acme_order_v1",
      "businessRef": "PO-1001",
      "controlRef": "000000417",
      "stage": "translated",
      "status": "ok",
      "ackState": "none",
      "test": false
    },
    {
      "id": "0c9517d2-48f4-5ca5-8a83-b4649a6876be",
      "type": "failed",
      "at": "2025-12-31T23:59:52.008Z",
      "artifactId": "01941f0a-7c3d-7e4f-9a52-6b7c8d9e0f12",
      "kind": "document",
      "direction": "in",
      "fromPartner": "ACME-RETAIL",
      "toPartner": "NORTHWIND",
      "messageType": "acme_order_v1",
      "controlRef": "000000418",
      "stage": "parsed",
      "status": "error",
      "ackState": "none",
      "errorCode": "FIELD_INVALID",
      "test": false
    }
  ]
}
```

## Verify a delivery

Check every request before you trust it: the signature proves it came from Spur and was not
changed, and the timestamp stops an old request from being sent again. Verify the raw body bytes
as they arrived, before you parse the JSON; a parsed and re-serialized body no longer matches.

This verifier uses only Node's built-in `crypto`. It is the file
`docs/guide/integrate/verify-webhook.ts` in the Spur repository, and Spur's own tests run it against
Spur's real signing code, both signatures of a rotation included.

```ts file=verify-webhook.ts
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Deliveries signed longer ago than this are refused as replays. */
export const MAX_AGE_SECONDS = 5 * 60;

export interface Delivery {
  /** The request headers, names in lower case, as Node's `IncomingMessage` gives them. */
  headers: Record<string, string | string[] | undefined>;
  /** The raw request body, exactly as received: verify before you parse the JSON. */
  body: Buffer;
}

/** A header that appears exactly once, or undefined. */
function single(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * True when the delivery was signed by Spur with `secret` and its timestamp is less than five
 * minutes old. During a rotation Spur sends two signatures; either one matching is enough.
 * `nowSeconds` is the current Unix time, such as `Math.floor(Date.now() / 1000)`.
 */
export function verifyWebhook(delivery: Delivery, secret: string, nowSeconds: number): boolean {
  const id = single(delivery.headers['spur-webhook-id']);
  const timestamp = single(delivery.headers['spur-webhook-timestamp']);
  const signatures = single(delivery.headers['spur-webhook-signature']);
  if (id === undefined || timestamp === undefined || signatures === undefined) return false;
  if (!/^[0-9]{1,12}$/.test(timestamp)) return false;

  // Too old is a replay; far in the future is a clock that is wrong, or a forgery.
  const age = nowSeconds - Number(timestamp);
  if (age > MAX_AGE_SECONDS || age < -MAX_AGE_SECONDS) return false;

  // The signed text is "<id>.<timestamp>.<body>", the body as raw bytes.
  const expected = createHmac('sha256', secret)
    .update(`${id}.${timestamp}.`)
    .update(delivery.body)
    .digest();

  return signatures.split(',').some((part) => {
    const value = part.trim();
    if (!/^v1=[0-9a-f]{64}$/.test(value)) return false;
    // Compare in constant time, so the answer's timing tells an attacker nothing.
    return timingSafeEqual(Buffer.from(value.slice(3), 'hex'), expected);
  });
}
```

It accepts a request when any `v1=` value matches, so it works with either secret during a
rotation. It refuses a missing header, a changed body, a wrong secret, and a timestamp more than 5
minutes old (or more than 5 minutes ahead, which means a clock is wrong). Keep your server's clock
synchronized.

A receiver on Node's `http` module reads the body whole, then checks it:

```ts
import { createServer } from 'node:http';
import { verifyWebhook } from './verify-webhook.ts';

const secret = process.env.SPUR_WEBHOOK_SECRET ?? '';

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const now = Math.floor(Date.now() / 1000);
    if (!verifyWebhook({ headers: req.headers, body }, secret, now)) {
      res.writeHead(401).end();
      return;
    }
    // Hand the events to your own queue, then answer at once.
    res.writeHead(204).end();
  });
}).listen(8080);
```

## What your receiver answers

Answer with any 2xx status within 5 seconds. Spur reads at most 4 KiB of the answer and keeps none
of it, so the answer body does not matter. Do the real work after answering: put the events on your
own queue and answer `204`.

Any other answer is a failed attempt: a 3xx (Spur follows no redirects), a 4xx, a 5xx, or no answer
within 5 seconds. Spur then retries, as described below.

Deliveries are at least once and may arrive out of order. The same event can arrive twice, for
example when your answer was lost, so drop events whose `id` you have already handled. Order
events by their `at` time, not by when they arrive.

## Retries and the delivery log

A failed attempt is retried after 30 seconds, then after a delay that doubles each time, at most 15
minutes, until 24 hours after the first attempt. After that the delivery is recorded as failed and
not tried again. A slow or failing receiver never delays document processing.

Each attempt is kept for 7 days in the subscription's delivery log: on the Webhooks screen, and in
the API's `webhookDeliveries` query. An entry shows the time, the attempt number, the number of
events, the HTTP status (empty when no answer came) and an outcome:

- `delivered`: a 2xx answer.
- `retrying`: the attempt failed and another follows, usually with
  [`CHANNEL_REJECTED`](../reference/errors.md#CHANNEL_REJECTED) for a non-2xx answer or
  [`CHANNEL_UNREACHABLE`](../reference/errors.md#CHANNEL_UNREACHABLE) for no answer.
- `failed`: the 24 hours ran out.
- `refused`: the destination broke the rules below; it is never retried.

The log never holds the URL, the request body or the receiver's answer.

## Destination rules

Spur delivers only to public addresses. The check runs on the address each connection is made to,
after name resolution, so a name that later resolves to an internal address is refused too.
Loopback, private, link-local and other special-purpose ranges are refused, unless the operator of
the deployment allows a network. On the hosted runtime the URL must use https; a URL with a user
name or password in it is not accepted. Spur follows no redirects: a 3xx answer counts as a failed
attempt. An attempt to a refused destination is logged as `refused` and not retried; fix the URL
with **Replace URL**.

On a local Spur (runtime `local`), private addresses and plain http are allowed, so a receiver on
your own machine works while you develop it.

## Send a test event

**Send test event** on a subscription queues one test event for it, of the subscription's first
event type, for a document that does not exist. It is signed and delivered like any other request
and appears in the delivery log, so it checks the URL, the secret and your verifier end to end.
Its `"test": true` field lets your receiver tell it apart. The API equivalent is `sendTestWebhook`.

## Limits

| Limit | Value |
| --- | --- |
| Time your receiver has to answer | 5 seconds |
| Answer Spur reads | 4 KiB |
| Age at which your receiver refuses a timestamp | 5 minutes |
| Delay between retries | 30 seconds, doubling, at most 15 minutes |
| Retries stop after | 24 hours |
| Delivery log kept | 7 days |
| Both secrets sign after a rotation, for | 24 hours |
| Events in one request, at most | 200 |
| Subscriptions per tenant, at most | 20 |
