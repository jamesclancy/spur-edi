import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** HMAC replay window of Q-052: 5 minutes either side of the receiver's clock. */
export const HMAC_WINDOW_SECONDS = 300;

export const API_KEY_HEADER = 'x-spur-api-key';
export const TIMESTAMP_HEADER = 'x-spur-timestamp';
export const SIGNATURE_HEADER = 'x-spur-signature';

const TIMESTAMP = /^[0-9]{1,12}$/;
const SIGNATURE = /^sha256=([0-9a-fA-F]{64})$/;

/**
 * Constant-time string comparison. Both sides are hashed first, so neither the length nor the
 * content of the expected value leaks through timing (REQ-SEC-006).
 */
export function safeEqual(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** `sha256=<hex>` of HMAC-SHA256 over `<timestamp>.<raw body>` (Q-052). */
export function hmacSignature(key: string, timestamp: string, body: Uint8Array): string {
  const mac = createHmac('sha256', key);
  mac.update(`${timestamp}.`, 'utf8');
  mac.update(body);
  return `sha256=${mac.digest('hex')}`;
}

export type HmacCheck = 'ok' | 'missing' | 'malformed' | 'expired' | 'mismatch';

/**
 * Verifies the Q-052 signature headers against the raw body as received. The timestamp is Unix
 * seconds and must be within 300 seconds of `nowMs` in either direction; 300 itself passes.
 */
export function verifyHmac(
  headers: Headers,
  body: Uint8Array,
  key: string,
  nowMs: number,
): HmacCheck {
  const timestamp = headers.get(TIMESTAMP_HEADER);
  const signature = headers.get(SIGNATURE_HEADER);
  if (timestamp === null || signature === null) return 'missing';
  const match = SIGNATURE.exec(signature.trim());
  if (!TIMESTAMP.test(timestamp) || match === null) return 'malformed';
  const skew = Math.abs(Math.floor(nowMs / 1000) - Number(timestamp));
  if (skew > HMAC_WINDOW_SECONDS) return 'expired';
  const given = Buffer.from((match[1] as string).toLowerCase(), 'hex');
  const expected = createHmac('sha256', key).update(`${timestamp}.`, 'utf8').update(body).digest();
  return timingSafeEqual(given, expected) ? 'ok' : 'mismatch';
}
