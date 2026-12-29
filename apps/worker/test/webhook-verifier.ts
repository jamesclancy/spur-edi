import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * WP-813 deliverable 5: a receiver's check, written from the text of Q-962 alone and not from
 * the implementation. "Each request carries `Spur-Webhook-Id` (the delivery id),
 * `Spur-Webhook-Timestamp` (Unix seconds) and `Spur-Webhook-Signature: v1=<hex HMAC-SHA256 of
 * "<id>.<timestamp>.<body>">` ... the header carries two `v1=` values ... Receivers reject
 * timestamps more than 5 minutes old." The secret is the string Spur showed once.
 */
export function verifyWebhook(request: {
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  secret: string;
  nowSeconds: number;
}): boolean {
  const header = (name: string) => {
    const value = request.headers[name];
    return typeof value === 'string' ? value : undefined;
  };
  const id = header('spur-webhook-id');
  const timestamp = header('spur-webhook-timestamp');
  const signature = header('spur-webhook-signature');
  if (id === undefined || timestamp === undefined || signature === undefined) return false;
  if (!/^[0-9]+$/.test(timestamp)) return false;
  if (request.nowSeconds - Number(timestamp) > 5 * 60) return false;
  const expected = createHmac('sha256', request.secret)
    .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`), request.body]))
    .digest();
  return signature.split(',').some((part) => {
    const value = part.trim();
    if (!value.startsWith('v1=')) return false;
    const given = Buffer.from(value.slice(3), 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** The `v1=` values of a signature header. */
export const signatureValues = (header: string | string[] | undefined): string[] =>
  typeof header === 'string' ? header.split(',').map((v) => v.trim()) : [];
