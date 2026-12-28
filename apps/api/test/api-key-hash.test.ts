import crypto from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { generateApiKeyFor } from '@spur/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthenticator } from '../src/auth.ts';
import { clock, FakeRepo, FakeUserinfo, KEY_IDS, verifier } from './fakes.ts';

// WP-533 (R-05): the API key check never blocks the event loop, and a key that cannot
// authenticate costs no hash. Timing is proved by spies, not by the clock.

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 'OK';
  } catch (error) {
    return (error as { extensions?: { code?: string } }).extensions?.code;
  }
};

/** Spies on every hash function a key check could call. */
function hashSpies() {
  return {
    createHash: vi.spyOn(crypto, 'createHash'),
    scrypt: vi.spyOn(crypto, 'scrypt'),
    scryptSync: vi.spyOn(crypto, 'scryptSync'),
  };
}

/** An old-format hash, as WP-005 stored them. */
function legacyScryptHash(rawKey: string): string {
  const salt = Buffer.alloc(16, 3);
  const hash = crypto.scryptSync(rawKey, salt, 32, { N: 16_384, r: 8, p: 1 });
  return ['scrypt', 16_384, 8, 1, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WP-533 AC1 AC2 AC3 API key check', () => {
  it.each([
    ['a revoked key', (r: FakeRepo) => r.rawKeys.revoked],
    [
      'a well-formed key whose id has no row',
      () => generateApiKeyFor('01940000-0000-7000-8000-00000000dead'),
    ],
  ])('R-05 REQ-API-003 %s is refused before any hash', async (_, key) => {
    const repo = new FakeRepo();
    const auth = createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new FakeUserinfo(),
      profiles: repo,
      mfaPolicy: repo,
    });
    const raw = key(repo);
    const spies = hashSpies();
    expect(await codeOf(auth.authenticate(new Headers({ 'x-api-key': raw })))).toBe(
      'UNAUTHENTICATED',
    );
    expect(spies.createHash).not.toHaveBeenCalled();
    expect(spies.scrypt).not.toHaveBeenCalled();
    expect(spies.scryptSync).not.toHaveBeenCalled();
  });

  it('R-05 REQ-API-003 revoked, unknown and wrong keys get the same answer', async () => {
    const repo = new FakeRepo();
    const auth = createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new FakeUserinfo(),
      profiles: repo,
      mfaPolicy: repo,
    });
    const answers = await Promise.all(
      [
        repo.rawKeys.revoked,
        generateApiKeyFor('01940000-0000-7000-8000-00000000dead'),
        `${repo.rawKeys.adminByAdmin.slice(0, -2)}xx`,
      ].map(async (k) => {
        try {
          await auth.authenticate(new Headers({ 'x-api-key': k }));
          return null;
        } catch (error) {
          const e = error as { message: string; extensions?: unknown };
          return JSON.stringify({ message: e.message, extensions: e.extensions });
        }
      }),
    );
    expect(answers[0]).not.toBeNull();
    expect(new Set(answers).size).toBe(1);
  });

  it('R-05 REQ-SEC-005 a new key is stored as sha256, authenticates and calls no scrypt', async () => {
    const repo = new FakeRepo();
    const stored = repo.keys.find((k) => k.id === KEY_IDS.adminByAdmin);
    expect(stored?.keyHash).toMatch(/^sha256\$/);
    const auth = createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new FakeUserinfo(),
      profiles: repo,
      mfaPolicy: repo,
    });
    const spies = hashSpies();
    const session = await auth.authenticate(
      new Headers({ 'x-api-key': repo.rawKeys.adminByAdmin }),
    );
    expect(session.principal).toMatchObject({ kind: 'api-key', apiKeyId: KEY_IDS.adminByAdmin });
    expect(spies.createHash).toHaveBeenCalledWith('sha256');
    expect(spies.scrypt).not.toHaveBeenCalled();
    expect(spies.scryptSync).not.toHaveBeenCalled();
  });

  it('R-05 REQ-SEC-005 a wrong key with a valid id is UNAUTHENTICATED', async () => {
    const repo = new FakeRepo();
    const auth = createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new FakeUserinfo(),
      profiles: repo,
      mfaPolicy: repo,
    });
    const wrong = generateApiKeyFor(KEY_IDS.adminByAdmin);
    expect(await codeOf(auth.authenticate(new Headers({ 'x-api-key': wrong })))).toBe(
      'UNAUTHENTICATED',
    );
  });

  it('R-05 a key stored as an old scrypt hash authenticates through the async crypto.scrypt', async () => {
    const repo = new FakeRepo();
    const row = repo.keys.find((k) => k.id === KEY_IDS.adminByAdmin);
    if (!row) throw new Error('fixture key missing');
    row.keyHash = legacyScryptHash(repo.rawKeys.adminByAdmin);
    const auth = createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new FakeUserinfo(),
      profiles: repo,
      mfaPolicy: repo,
    });
    const spies = hashSpies();
    const session = await auth.authenticate(
      new Headers({ 'x-api-key': repo.rawKeys.adminByAdmin }),
    );
    expect(session.principal.apiKeyId).toBe(KEY_IDS.adminByAdmin);
    expect(spies.scrypt).toHaveBeenCalledTimes(1);
    expect(spies.scryptSync).not.toHaveBeenCalled();
    const wrong = generateApiKeyFor(KEY_IDS.adminByAdmin);
    expect(await codeOf(auth.authenticate(new Headers({ 'x-api-key': wrong })))).toBe(
      'UNAUTHENTICATED',
    );
  });

  it('R-05 no scryptSync in apps/api/src', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts')) files.push(path);
      }
    };
    walk(new URL('../src', import.meta.url).pathname);
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) expect(readFileSync(file, 'utf8'), file).not.toMatch(/scryptSync/);
  });
});
