import crypto from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  apiKeyIdOf,
  generateApiKey,
  generateApiKeyFor,
  hashApiKey,
  verifyApiKey,
} from '../src/api-key.ts';

/** An old-format hash, as WP-005 stored them: `scrypt$N$r$p$<salt>$<hash>`. */
function legacyScryptHash(rawKey: string): string {
  const salt = Buffer.alloc(16, 7);
  const hash = crypto.scryptSync(rawKey, salt, 32, { N: 16_384, r: 8, p: 1 });
  return ['scrypt', 16_384, 8, 1, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API key hashing (WP-005, WP-533)', () => {
  it('REQ-SEC-005 keys are random 32-byte values', () => {
    const a = generateApiKey();
    expect(a).toMatch(/^spur_[\w-]{43}$/);
    expect(Buffer.from(a.slice(5), 'base64url')).toHaveLength(32);
    expect(generateApiKey()).not.toBe(a);
  });

  it('R-05 REQ-SEC-005 a new key is stored as a salted sha256 hash that verifies only the right key', async () => {
    const key = generateApiKey();
    const h1 = hashApiKey(key);
    const h2 = hashApiKey(key);
    expect(h1).not.toContain(key);
    expect(h1).not.toBe(h2);
    expect(h1).toMatch(/^sha256\$[\w-]{22}\$[\w-]{43}$/);
    expect(await verifyApiKey(key, h1)).toBe(true);
    expect(await verifyApiKey(key, h2)).toBe(true);
    expect(await verifyApiKey(`${key}x`, h1)).toBe(false);
  });

  it('R-05 REQ-SEC-005 verifying a sha256 hash calls no scrypt function', async () => {
    const key = generateApiKey();
    const stored = hashApiKey(key);
    const scrypt = vi.spyOn(crypto, 'scrypt');
    const scryptSync = vi.spyOn(crypto, 'scryptSync');
    expect(await verifyApiKey(key, stored)).toBe(true);
    expect(await verifyApiKey(`${key}x`, stored)).toBe(false);
    expect(scrypt).not.toHaveBeenCalled();
    expect(scryptSync).not.toHaveBeenCalled();
  });

  it('R-05 an old scrypt hash still verifies through the async crypto.scrypt, never scryptSync', async () => {
    const key = generateApiKey();
    const stored = legacyScryptHash(key);
    const scrypt = vi.spyOn(crypto, 'scrypt');
    const scryptSync = vi.spyOn(crypto, 'scryptSync');
    expect(await verifyApiKey(key, stored)).toBe(true);
    expect(await verifyApiKey(`${key}x`, stored)).toBe(false);
    expect(scrypt).toHaveBeenCalledTimes(2);
    expect(scryptSync).not.toHaveBeenCalled();
  });

  it('R-05 no scryptSync in packages/db/src', () => {
    const roots = [new URL('../src', import.meta.url)];
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts')) files.push(path);
      }
    };
    for (const root of roots) walk(root.pathname);
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) expect(readFileSync(file, 'utf8'), file).not.toMatch(/scryptSync/);
  });

  it('R-05 REQ-SEC-005 a malformed hash never verifies and never throws', async () => {
    const key = generateApiKey();
    const good = hashApiKey(key);
    const [, salt, hash] = good.split('$') as [string, string, string];
    const legacy = legacyScryptHash(key);
    for (const bad of [
      '',
      'plain',
      'bcrypt$1$2$3$4$5',
      'md5$abc$def',
      `SHA256$${salt}$${hash}`,
      // Truncated hashes.
      `sha256$${salt}$${hash.slice(0, 20)}`,
      `sha256$${salt}$`,
      `sha256$${salt}`,
      legacy.slice(0, -10),
      // Empty salts.
      `sha256$$${hash}`,
      `scrypt$16384$8$1$$${legacy.split('$')[5]}`,
      // Bad scrypt parameters.
      'scrypt$0$8$1$abc$def',
      'scrypt$16384$8$1$$',
      'scrypt$3$8$1$abc$def',
      'scrypt$1099511627776$8$1$abc$def',
      'scrypt$16384$8$1$abc$def$extra',
    ]) {
      await expect(verifyApiKey(key, bad), bad).resolves.toBe(false);
    }
  });
});

describe('API keys that name their row (WP-501)', () => {
  const id = '0194aaaa-0000-7000-8000-00000000abcd';

  it('REQ-SEC-005 SPEC-Q-118 a key carries its row id and 32 random bytes', async () => {
    const key = generateApiKeyFor(id);
    expect(key).toMatch(/^spur_0194aaaa00007000800000000000abcd[\w-]{43}$/);
    expect(Buffer.from(key.slice(37), 'base64url')).toHaveLength(32);
    expect(generateApiKeyFor(id)).not.toBe(key);
    expect(apiKeyIdOf(key)).toBe(id);
    expect(await verifyApiKey(key, hashApiKey(key))).toBe(true);
  });

  it('REQ-SEC-005 any other string names no row', () => {
    expect(apiKeyIdOf(generateApiKey())).toBeNull();
    expect(apiKeyIdOf('spur_xyz')).toBeNull();
    expect(apiKeyIdOf('')).toBeNull();
    expect(() => generateApiKeyFor('nope')).toThrow(TypeError);
  });
});
