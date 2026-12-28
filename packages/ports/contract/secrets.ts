import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SecretStore } from '../src/index.ts';
import { type AdapterCleanup, type AdapterFactory, expectSpurError } from './helpers.ts';

export interface SecretStoreHarness {
  store: SecretStore;
  /** Every log line the adapter wrote, serialized, as captured by a logger spy. */
  logLines(): string[];
}

const SECRET = { username: 'ftp-user-7731', password: 's3cr3t-Pa55word-value' };

/** REQ-ARC-003 shared SecretStore suite (REQ-DB-006, REQ-CH-004). */
export function describeSecretStore(
  name: string,
  makeAdapter: AdapterFactory<SecretStoreHarness>,
  cleanup: AdapterCleanup<SecretStoreHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 SecretStore contract: ${name}`, () => {
    let h: SecretStoreHarness;
    beforeEach(async () => {
      h = await makeAdapter();
    });
    afterEach(async () => {
      await cleanup(h);
    });

    it('REQ-DB-006 put returns the ref and get returns the value', async () => {
      expect(await h.store.put('channel/acme-ftp', SECRET)).toBe('channel/acme-ftp');
      expect(await h.store.get('channel/acme-ftp')).toEqual(SECRET);
    });

    it('REQ-DB-006 put replaces an existing value', async () => {
      await h.store.put('channel/acme-ftp', SECRET);
      await h.store.put('channel/acme-ftp', { token: "it's-new" });
      expect(await h.store.get('channel/acme-ftp')).toEqual({ token: "it's-new" });
    });

    it('REQ-CH-004 get of an unknown ref fails with SpurError NOT_FOUND', async () => {
      await expectSpurError(h.store.get('channel/unknown'), 'NOT_FOUND');
    });

    it('REQ-CON-003 rejects a value that is not a record of strings, and an invalid ref', async () => {
      await expectSpurError(
        h.store.put('channel/x', { port: 22 } as unknown as Record<string, string>),
        'CONFIG_INVALID',
      );
      await expectSpurError(h.store.put('', SECRET), 'CONFIG_INVALID');
      await expectSpurError(h.store.put('Channel X!', SECRET), 'CONFIG_INVALID');
    });

    it('CR-088 delete then get fails with SpurError NOT_FOUND', async () => {
      await h.store.put('channel/acme-ftp', SECRET);
      await h.store.delete('channel/acme-ftp');
      await expectSpurError(h.store.get('channel/acme-ftp'), 'NOT_FOUND');
    });

    it('CR-088 deleting twice and deleting an unknown ref succeed', async () => {
      await h.store.put('channel/acme-ftp', SECRET);
      await expect(h.store.delete('channel/acme-ftp')).resolves.toBeUndefined();
      await expect(h.store.delete('channel/acme-ftp')).resolves.toBeUndefined();
      await expect(h.store.delete('channel/never-written')).resolves.toBeUndefined();
      await expectSpurError(h.store.get('channel/acme-ftp'), 'NOT_FOUND');
    });

    it("CR-088 REQ-SEC-003 deleting one tenant's ref leaves another tenant's ref in place", async () => {
      await h.store.put('channel/tenant-a/c1', SECRET);
      await h.store.put('channel/tenant-b/c1', { token: 'tenant-b-token' });
      await h.store.delete('channel/tenant-a/c1');
      await expectSpurError(h.store.get('channel/tenant-a/c1'), 'NOT_FOUND');
      expect(await h.store.get('channel/tenant-b/c1')).toEqual({ token: 'tenant-b-token' });
    });

    it('CR-088 REQ-CON-003 delete of an invalid ref fails with CONFIG_INVALID', async () => {
      await expectSpurError(h.store.delete(''), 'CONFIG_INVALID');
      await expectSpurError(h.store.delete('Channel X!'), 'CONFIG_INVALID');
      await expectSpurError(h.store.delete('channel/../x'), 'CONFIG_INVALID');
    });

    it('REQ-DB-006 no adapter log line contains a secret value', async () => {
      await h.store.put('channel/acme-ftp', SECRET);
      await h.store.get('channel/acme-ftp');
      await h.store.delete('channel/acme-ftp');
      await h.store.delete('channel/acme-ftp');
      await h.store.get('channel/unknown').catch(() => undefined);
      await h.store
        .put('channel/x', { port: 22 } as unknown as Record<string, string>)
        .catch(() => undefined);
      const lines = h.logLines();
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).not.toContain(SECRET.password);
        expect(line).not.toContain(SECRET.username);
      }
    });
  });
}
