import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/** scrypt cost parameters for API key hashes (REQ-SEC-005). */
const N = 16_384;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const PREFIX = 'spur_';

/** A new random 32-byte API key (REQ-SEC-005), shown once and never stored. */
export function generateApiKey(): string {
  return `${PREFIX}${randomBytes(32).toString('base64url')}`;
}

/**
 * Salted hash of an API key for `api_key.key_hash`:
 * `scrypt$N$r$p$<salt base64url>$<hash base64url>`. The raw key is never stored.
 */
export function hashApiKey(rawKey: string, salt: Buffer = randomBytes(SALT_LENGTH)): string {
  const hash = scryptSync(rawKey, salt, KEY_LENGTH, { N, r: R, p: P });
  return ['scrypt', N, R, P, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

/** True when `rawKey` matches a hash made by `hashApiKey`. Constant time in the hash compare. */
export function verifyApiKey(rawKey: string, keyHash: string): boolean {
  const parts = keyHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [n, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4] ?? '', 'base64url');
  const expected = Buffer.from(parts[5] ?? '', 'base64url');
  if (!n || !r || !p || salt.length === 0 || expected.length === 0) return false;
  const actual = scryptSync(rawKey, salt, expected.length, { N: n, r, p });
  return timingSafeEqual(actual, expected);
}
