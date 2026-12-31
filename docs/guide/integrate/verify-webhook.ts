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
