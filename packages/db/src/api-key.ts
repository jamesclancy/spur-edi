// The default import, so every hash call goes through the module object (tests spy on it).
import crypto from 'node:crypto';

const SALT_LENGTH = 16;
const SHA256_LENGTH = 32;
const PREFIX = 'spur_';
/** Most memory a stored scrypt hash may ask for; WP-005 hashes use 16 MiB. */
const SCRYPT_MAX_MEMORY = 64 * 1024 * 1024;

/** A new random 32-byte API key (REQ-SEC-005), shown once and never stored. */
export function generateApiKey(): string {
  return `${PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

const sha256 = (salt: Buffer, rawKey: string): Buffer =>
  crypto.createHash('sha256').update(salt).update(rawKey, 'utf8').digest();

/**
 * Salted hash of an API key for `api_key.key_hash`: `sha256$<salt base64url>$<hash base64url>`,
 * with a 16-byte random salt (REQ-SEC-005). A key holds 32 random bytes, so a slow hash adds
 * nothing (R-05). The raw key is never stored.
 */
export function hashApiKey(rawKey: string, salt: Buffer = crypto.randomBytes(SALT_LENGTH)): string {
  return ['sha256', salt.toString('base64url'), sha256(salt, rawKey).toString('base64url')].join(
    '$',
  );
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const decode = (part: string | undefined): Buffer | null =>
  part !== undefined && BASE64URL.test(part) ? Buffer.from(part, 'base64url') : null;

function scryptAsync(
  rawKey: string,
  salt: Buffer,
  length: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(rawKey, salt, length, options, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

async function verifyScrypt(rawKey: string, parts: string[]): Promise<boolean> {
  if (parts.length !== 6) return false;
  const [n, r, p] = parts.slice(1, 4).map((v) => (/^\d{1,10}$/.test(v ?? '') ? Number(v) : 0));
  const salt = decode(parts[4]);
  const expected = decode(parts[5]);
  if (!n || !r || !p || !salt?.length || expected?.length !== SHA256_LENGTH) return false;
  try {
    const options = { N: n, r, p, maxmem: SCRYPT_MAX_MEMORY };
    const actual = await scryptAsync(rawKey, salt, expected.length, options);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    // Parameters scrypt refuses (N not a power of two, too much memory) verify nothing.
    return false;
  }
}

/**
 * True when `rawKey` matches a stored hash: `sha256$...` from `hashApiKey`, or `scrypt$...` from
 * WP-005, verified with the async `crypto.scrypt` so it never blocks the event loop (R-05). Any
 * other or malformed value is false; it never throws. Constant time in the hash compare.
 */
export async function verifyApiKey(rawKey: string, keyHash: string): Promise<boolean> {
  const parts = keyHash.split('$');
  if (parts[0] === 'scrypt') return verifyScrypt(rawKey, parts);
  if (parts[0] !== 'sha256' || parts.length !== 3) return false;
  const salt = decode(parts[1]);
  const expected = decode(parts[2]);
  if (!salt?.length || expected?.length !== SHA256_LENGTH) return false;
  return crypto.timingSafeEqual(sha256(salt, rawKey), expected);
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
  return `${PREFIX}${hex}${crypto.randomBytes(32).toString('base64url')}`;
}

/** The row id named by a raw key from `generateApiKeyFor`, or null for any other string. */
export function apiKeyIdOf(rawKey: string): string | null {
  const hex = KEY_WITH_ID.exec(rawKey)?.[1];
  if (hex === undefined) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
