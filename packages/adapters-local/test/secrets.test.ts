import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnvFileSecretStore, secretEnvName } from '../src/index.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'spur-secrets-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('REQ-DB-006 .env.local SecretStore', () => {
  it('REQ-DB-006 maps refs to variable names one to one', () => {
    expect(secretEnvName('channel/acme-ftp')).toBe('SPUR_SECRET_CHANNEL__ACME_FTP');
    expect(secretEnvName('channel-acme/ftp')).toBe('SPUR_SECRET_CHANNEL_ACME__FTP');
    expect(() => secretEnvName('a--b')).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });

  it('REQ-DB-006 keeps other lines and writes one JSON line per ref', async () => {
    const path = join(dir, '.env.local');
    await writeFile(path, 'OTHER=1\n# comment\n');
    const store = new EnvFileSecretStore({ path });
    await store.put('channel/acme-ftp', { password: "o'neil" });
    await store.put('channel/acme-ftp', { password: 'second' });
    const text = await readFile(path, 'utf8');
    expect(text).toBe(
      `OTHER=1\n# comment\nSPUR_SECRET_CHANNEL__ACME_FTP='{"password":"second"}'\n`,
    );
    await store.put('channel/quote', { password: "o'neil" });
    expect(await store.get('channel/quote')).toEqual({ password: "o'neil" });
  });

  it('WP-802 AC1 delete removes only the ref line and keeps every other line', async () => {
    const path = join(dir, '.env.local');
    await writeFile(path, 'OTHER=1\n# comment\n');
    const store = new EnvFileSecretStore({ path });
    await store.put('channel/acme-ftp', { password: 'a' });
    await store.put('channel/acme-ftp-2', { password: 'b' });
    await Promise.all([store.delete('channel/acme-ftp'), store.put('channel/other', { k: 'v' })]);
    expect(await readFile(path, 'utf8')).toBe(
      `OTHER=1\n# comment\nSPUR_SECRET_CHANNEL__ACME_FTP_2='{"password":"b"}'\n` +
        `SPUR_SECRET_CHANNEL__OTHER='{"k":"v"}'\n`,
    );
    await store.delete('channel/unknown');
    await store.delete('channel/acme-ftp-2');
    expect(await readFile(path, 'utf8')).toBe(
      `OTHER=1\n# comment\nSPUR_SECRET_CHANNEL__OTHER='{"k":"v"}'\n`,
    );
  });

  it('REQ-DB-006 concurrent puts in one process keep every ref', async () => {
    const path = join(dir, '.env.local');
    const store = new EnvFileSecretStore({ path });
    const refs = Array.from({ length: 8 }, (_, i) => `channel/c${i}`);
    await Promise.all(refs.map((ref, i) => store.put(ref, { password: `p${i}` })));
    for (const [i, ref] of refs.entries()) {
      expect(await store.get(ref)).toEqual({ password: `p${i}` });
    }
  });

  it('REQ-CH-004 reads a hand-written file and rejects a malformed line without echoing it', async () => {
    const path = join(dir, '.env.local');
    await writeFile(
      path,
      `SPUR_SECRET_CHANNEL__OK='{"user":"u"}'\nSPUR_SECRET_CHANNEL__BAD=hunter2-not-json\nSPUR_SECRET_CHANNEL__NUM='{"port":22}'\n`,
    );
    const store = new EnvFileSecretStore({ path });
    expect(await store.get('channel/ok')).toEqual({ user: 'u' });
    const error = await store.get('channel/bad').catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ name: 'SpurError', code: 'CONFIG_INVALID' });
    expect(JSON.stringify(error) + String((error as Error).message)).not.toContain('hunter2');
    await expect(store.get('channel/num')).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('REQ-DB-006 defaults to .env.local in the working directory', () => {
    expect(new EnvFileSecretStore().path).toBe(join(process.cwd(), '.env.local'));
  });
});
