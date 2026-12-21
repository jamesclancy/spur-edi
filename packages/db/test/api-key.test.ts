import { describe, expect, it } from 'vitest';
import {
  apiKeyIdOf,
  generateApiKey,
  generateApiKeyFor,
  hashApiKey,
  verifyApiKey,
} from '../src/api-key.ts';

describe('API key hashing (WP-005)', () => {
  it('REQ-SEC-005 keys are random 32-byte values', () => {
    const a = generateApiKey();
    expect(a).toMatch(/^spur_[\w-]{43}$/);
    expect(Buffer.from(a.slice(5), 'base64url')).toHaveLength(32);
    expect(generateApiKey()).not.toBe(a);
  });

  it('REQ-SEC-005 the stored value is a salted hash that verifies only the right key', () => {
    const key = generateApiKey();
    const h1 = hashApiKey(key);
    const h2 = hashApiKey(key);
    expect(h1).not.toContain(key);
    expect(h1).not.toBe(h2);
    expect(h1).toMatch(/^scrypt\$16384\$8\$1\$[\w-]+\$[\w-]+$/);
    expect(verifyApiKey(key, h1)).toBe(true);
    expect(verifyApiKey(key, h2)).toBe(true);
    expect(verifyApiKey(`${key}x`, h1)).toBe(false);
  });

  it('REQ-SEC-005 a malformed hash never verifies', () => {
    for (const bad of [
      '',
      'plain',
      'bcrypt$1$2$3$4$5',
      'scrypt$0$8$1$abc$def',
      'scrypt$16384$8$1$$',
    ]) {
      expect(verifyApiKey('k', bad)).toBe(false);
    }
  });
});

describe('API keys that name their row (WP-501)', () => {
  const id = '0194aaaa-0000-7000-8000-00000000abcd';

  it('REQ-SEC-005 SPEC-Q-118 a key carries its row id and 32 random bytes', () => {
    const key = generateApiKeyFor(id);
    expect(key).toMatch(/^spur_0194aaaa00007000800000000000abcd[\w-]{43}$/);
    expect(Buffer.from(key.slice(37), 'base64url')).toHaveLength(32);
    expect(generateApiKeyFor(id)).not.toBe(key);
    expect(apiKeyIdOf(key)).toBe(id);
    expect(verifyApiKey(key, hashApiKey(key))).toBe(true);
  });

  it('REQ-SEC-005 any other string names no row', () => {
    expect(apiKeyIdOf(generateApiKey())).toBeNull();
    expect(apiKeyIdOf('spur_xyz')).toBeNull();
    expect(apiKeyIdOf('')).toBeNull();
    expect(() => generateApiKeyFor('nope')).toThrow(TypeError);
  });
});
