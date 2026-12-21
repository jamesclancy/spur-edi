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

const KEY_WITH_ID = /^spur_([0-9a-f]{32})([A-Za-z0-9_-]{43})$/;

/**
 * A new raw API key that names its row: `spur_<row id, 32 hex><32 random bytes, base64url>`.
 * Hashes are salted, so a key cannot be found by its hash; the id finds the row, and the
 * salted hash of the whole key proves it (REQ-SEC-005). SPEC-Q-118
 */
export function generateApiKeyFor(id: string): string {
  const hex = id.replaceAll('-', '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new TypeError('API key id must be a UUID');
  return `${PREFIX}${hex}${randomBytes(32).toString('base64url')}`;
}

/** The row id named by a raw key from `generateApiKeyFor`, or null for any other string. */
export function apiKeyIdOf(rawKey: string): string | null {
  const hex = KEY_WITH_ID.exec(rawKey)?.[1];
  if (hex === undefined) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
