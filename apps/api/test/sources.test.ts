import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemorySearchIndex,
} from '@spur/adapters-local';
import {
  type ApiKeyRow,
  type ApiKeysRepository,
  type AuditRepository,
  type Database,
  type MemberRow,
  type MembersRepository,
  verifyApiKey,
} from '@spur/db';
import type { AuditEntry } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { databaseAdminSource } from '../src/sources/admin.ts';
import { MAX_COUNTER_PAGES, trackingCountersSource } from '../src/sources/counters.ts';
import { realSources } from '../src/sources/index.ts';
import { channelDeps, clock, NOW, T, U } from './fakes.ts';

// Unit tests of the WP-505 sources over in-memory repositories; admin.int.test.ts runs them
// against Postgres.

const KEY = '01940000-0000-7000-8000-000000001301';

/** A Database whose transactions just run the callback with a marker transaction. */
const TX = { execute: async () => ({ rows: [] }) };
const db = { transaction: async (fn: (tx: unknown) => unknown) => fn(TX) } as unknown as Database;

function repos() {
  const members: MemberRow[] = [{ userId: U.ada, role: 'admin' }];
  const keys: (ApiKeyRow & { keyHash: string })[] = [];
  const membersRepo: MembersRepository = {
    list: async (_, first, after) => {
      const rest = members.filter((m) => after === null || m.userId > after);
      return { items: rest.slice(0, first), hasNextPage: rest.length > first };
    },
    get: async (_, userId) => members.find((m) => m.userId === userId) ?? null,
    upsert: async (_, __, row) => {
      const found = members.find((m) => m.userId === row.userId);
      if (found) found.role = row.role;
      else members.push({ ...row });
    },
    remove: async (_, __, userId) => {
      const i = members.findIndex((m) => m.userId === userId);
      return i < 0 ? null : (members.splice(i, 1)[0] ?? null);
    },
    lockMember: async (_, __, userId) => members.find((m) => m.userId === userId) ?? null,
    setScope: async (_, __, userId, scope) => {
      const found = members.find((m) => m.userId === userId);
      if (!found) return null;
      const before = { ...found };
      found.scope = scope;
      return before;
    },
    checkScope: async () => ({ unknownPartnerIds: [], unknownGroupIds: [], partners: 1 }),
    userIdsByEmail: async (email) => (email === 'bob@acme.test' ? [U.bob] : []),
    refreshProfile: async () => {},
  };
  const apiKeysRepo: ApiKeysRepository = {
    list: async () => keys,
    get: async (_, id) => keys.find((k) => k.id === id) ?? null,
    insert: async (_, row) => {
      const key = { ...row, lastUsedAt: null, revokedAt: null };
      keys.push(key);
      return key;
    },
    revoke: async (_, id, at) => {
      const key = keys.find((k) => k.id === id);
      if (!key) return null;
      key.revokedAt ??= at;
      return { ...key };
    },
    revokeByCreator: async (_, __, createdBy, at) =>
      keys
        .filter((k) => k.createdBy === createdBy && k.revokedAt === null)
        .map((key) => {
          const before = { ...key };
          key.revokedAt = at;
          return { before, after: { ...key } };
        }),
  };
  const filters: unknown[] = [];
  const audit: AuditRepository = {
    insert: async () => {},
    list: async (tenantId, filter, first, after) => {
      filters.push({ tenantId, filter, first, after });
      return {
        items: [
          {
            id: KEY,
            tenantId,
            actorId: U.ada,
            action: 'setRole',
            entityType: 'membership',
            entityId: U.bob,
            before: null,
            after: { role: 'viewer' },
            at: NOW,
          },
        ],
        hasNextPage: false,
      };
    },
  };
  return {
    members,
    keys,
    filters,
    all: { db, members: membersRepo, apiKeys: apiKeysRepo, audit },
  };
}

function recorder() {
  const entries: { entry: AuditEntry; tx: unknown }[] = [];
  return {
    entries,
    record: async (entry: AuditEntry, tx?: unknown) => {
      entries.push({ entry, tx });
    },
  };
}

describe('WP-505 database admin source', () => {
  it('REQ-API-008 setMembership audits inside the tenant transaction', async () => {
    const r = repos();
    const source = databaseAdminSource(r.all, T.acme, clock);
    const { entries, record } = recorder();
    expect(
      await source.setMembership(
        U.bob,
        'viewer',
        { requireMember: true, action: 'setRole' },
        record,
      ),
    ).toBeNull();
    expect(
      await source.setMembership(
        U.bob,
        'viewer',
        { requireMember: false, action: 'inviteUser' },
        record,
      ),
    ).toEqual({ tenantId: T.acme, userId: U.bob, role: 'viewer', scope: null });
    expect(entries).toEqual([
      {
        entry: expect.objectContaining({ action: 'inviteUser', before: null }),
        tx: TX,
      },
    ]);
    const page = await source.members(1, null);
    expect(page).toEqual({
      items: [{ tenantId: T.acme, userId: U.ada, role: 'admin', scope: null }],
      hasNextPage: true,
    });
    expect(await source.userIdsByEmail('bob@acme.test')).toEqual([U.bob]);
  });

  it('WP-803 AC1 REQ-API-008 removeMember audits the before image inside the tenant transaction', async () => {
    const r = repos();
    const source = databaseAdminSource(r.all, T.acme, clock);
    const { entries, record } = recorder();
    expect(await source.removeMember(U.bob, record)).toBeNull();
    expect(entries).toEqual([]);
    await source.setMembership(U.bob, 'operator', { requireMember: false, action: 'x' }, record);
    entries.length = 0;
    expect(await source.removeMember(U.bob, record)).toEqual({
      tenantId: T.acme,
      userId: U.bob,
      role: 'operator',
      scope: null,
    });
    expect(entries).toEqual([
      {
        entry: {
          action: 'removeMember',
          entityType: 'membership',
          entityId: U.bob,
          before: { userId: U.bob, role: 'operator' },
          after: null,
        },
        tx: TX,
      },
    ]);
    expect((await source.members(10, null)).items.map((m) => m.userId)).toEqual([U.ada]);
  });

  it("WP-841 AC1 AC5 REQ-API-013 REQ-API-008 removeMember revokes only that member's live keys and audits each in the transaction", async () => {
    const r = repos();
    const source = databaseAdminSource(r.all, T.acme, clock);
    const { entries, record } = recorder();
    await source.setMembership(U.bob, 'operator', { requireMember: false, action: 'x' }, record);
    const mine = await source.createApiKey(
      { name: 'b1', scopes: ['viewer'], createdById: U.bob },
      record,
    );
    const gone = await source.createApiKey(
      { name: 'b2', scopes: ['viewer'], createdById: U.bob },
      record,
    );
    const ada = await source.createApiKey(
      { name: 'a', scopes: ['admin'], createdById: U.ada },
      record,
    );
    const earlier = new Date('2026-12-20T00:00:00Z');
    const old = r.keys.find((k) => k.id === gone.apiKey.id);
    if (old) old.revokedAt = earlier;
    entries.length = 0;

    expect(await source.removeMember(U.bob, record)).toMatchObject({ userId: U.bob });
    const byId = new Map((await source.apiKeys()).map((k) => [k.id, k.revokedAt]));
    expect(byId.get(mine.apiKey.id)).toBe(NOW.toISOString());
    expect(byId.get(gone.apiKey.id)).toBe(earlier.toISOString());
    expect(byId.get(ada.apiKey.id)).toBeNull();
    expect(entries.map((e) => [e.entry.action, e.entry.entityId, e.tx])).toEqual([
      ['removeMember', U.bob, TX],
      ['revokeApiKey', mine.apiKey.id, TX],
    ]);
    expect(entries[1]?.entry).toEqual({
      action: 'revokeApiKey',
      entityType: 'api_key',
      entityId: mine.apiKey.id,
      before: { name: 'b1', scopes: ['viewer'], revokedAt: null },
      after: { name: 'b1', scopes: ['viewer'], revokedAt: NOW.toISOString() },
    });
    expect(JSON.stringify(entries)).not.toContain(mine.secret);
    expect(JSON.stringify(entries)).not.toContain('scrypt');
  });

  it('WP-841b AC3 REQ-SEC-005 createApiKey locks the creator membership first; without one it is FORBIDDEN and writes nothing', async () => {
    const r = repos();
    const calls: [string, string][] = [];
    const lockMember = r.all.members.lockMember;
    r.all.members.lockMember = async (tx, tenantId, userId) => {
      calls.push([tenantId, userId]);
      return lockMember(tx, tenantId, userId);
    };
    const source = databaseAdminSource(r.all, T.acme, clock);
    const { entries, record } = recorder();
    await expect(
      source.createApiKey({ name: 'x', scopes: ['viewer'], createdById: U.bob }, record),
    ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(r.keys).toEqual([]);
    expect(entries).toEqual([]);
    const created = await source.createApiKey(
      { name: 'a', scopes: ['admin'], createdById: U.ada },
      record,
    );
    expect(created.apiKey.createdById).toBe(U.ada);
    expect(calls).toEqual([
      [T.acme, U.bob],
      [T.acme, U.ada],
    ]);
    expect(entries.map((e) => e.entry.action)).toEqual(['createApiKey']);
  });

  it('WP-841 AC3 a not-found removal and a last-admin refusal revoke no key', async () => {
    const r = repos();
    const source = databaseAdminSource(r.all, T.acme, clock);
    const { entries, record } = recorder();
    // The in-memory members repository has no last-admin rule; the Postgres one throws.
    r.all.members.remove = async () => {
      throw Object.assign(new Error('A tenant must keep at least one admin'), {
        code: 'CONFIG_INVALID',
      });
    };
    await source.createApiKey({ name: 'a', scopes: ['admin'], createdById: U.ada }, record);
    entries.length = 0;
    await expect(source.removeMember(U.ada, record)).rejects.toThrow(/at least one admin/);
    r.all.members.remove = async () => null;
    expect(await source.removeMember(U.ada, record)).toBeNull();
    expect(r.keys.map((k) => k.revokedAt)).toEqual([null]);
    expect(entries).toEqual([]);
  });

  it('REQ-SEC-005 createApiKey stores a hash of the returned secret and audits no secret', async () => {
    const r = repos();
    const source = databaseAdminSource(r.all, T.acme, clock);
    const { entries, record } = recorder();
    const { apiKey, secret } = await source.createApiKey(
      { name: 'ci', scopes: ['viewer'], createdById: U.ada },
      record,
    );
    expect(await verifyApiKey(secret, r.keys[0]?.keyHash ?? '')).toBe(true);
    expect(apiKey).toMatchObject({ name: 'ci', revokedAt: null, createdById: U.ada });
    expect(JSON.stringify(entries)).not.toContain(secret);
    expect(await source.apiKeys()).toEqual([apiKey]);
    expect(await source.getApiKeys([apiKey.id, KEY])).toEqual([apiKey, null]);

    const revoked = await source.revokeApiKey(apiKey.id, record);
    expect(revoked?.revokedAt).toBe(NOW.toISOString());
    expect(await source.revokeApiKey(apiKey.id, record)).toEqual(revoked);
    expect(await source.revokeApiKey(KEY, record)).toBeNull();
    expect(entries.map((e) => e.entry.action)).toEqual(['createApiKey', 'revokeApiKey']);
  });

  it('REQ-SEC-008 auditEvents converts times at the boundary', async () => {
    const r = repos();
    const source = databaseAdminSource(r.all, T.acme, clock);
    const page = await source.auditEvents({ action: 'setRole', from: '2026-12-21T00:00:00Z' }, 10, {
      at: NOW.toISOString(),
      id: KEY,
    });
    expect(page.items[0]).toMatchObject({ at: NOW.toISOString(), entityId: U.bob });
    expect(r.filters[0]).toMatchObject({
      tenantId: T.acme,
      filter: { action: 'setRole', from: new Date('2026-12-21T00:00:00Z'), to: null },
      after: { at: NOW, id: KEY },
    });
  });

  it('Q-070 without a tenant every call is FORBIDDEN', async () => {
    const source = databaseAdminSource(repos().all, null, clock);
    await expect(source.apiKeys()).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});

describe('WP-505 tracking counters source', () => {
  it('REQ-CNT-002 lists every page, reads and resets per tenant', async () => {
    const tracking = createMemoryTrackingStore({ clock });
    for (let i = 0; i < 3; i += 1) {
      await tracking.allocateCounter(T.acme, `ctl:${i}`, { artifactId: KEY, callIndex: i });
    }
    await tracking.allocateCounter(T.globex, 'ctl:g', { artifactId: KEY, callIndex: 9 });
    const pages: { limit?: number; cursor?: string }[] = [];
    const paged = {
      getCounter: (t: string, k: string) => tracking.getCounter(t, k),
      resetCounter: (t: string, k: string, v: bigint) => tracking.resetCounter(t, k, v),
      listCounters: (t: string, p: string, page: { cursor?: string } = {}) => {
        pages.push(page);
        return tracking.listCounters(t, p, { ...page, limit: 1 });
      },
    };
    const source = trackingCountersSource(paged, T.acme);
    const listed = await source.list('ctl:');
    expect(listed.counters.map((c) => c.key)).toEqual(['ctl:0', 'ctl:1', 'ctl:2']);
    expect(listed.truncated).toBe(false);
    expect(pages.length).toBeGreaterThan(1);
    expect(await source.get('ctl:1')).toEqual({ key: 'ctl:1', value: '1' });
    expect(await source.get('ctl:g')).toBeNull();
    await source.reset('ctl:1', 42n);
    expect(await tracking.getCounter(T.acme, 'ctl:1')).toBe(42n);
    await expect(trackingCountersSource(tracking, null).get('x')).rejects.toMatchObject({
      extensions: { code: 'FORBIDDEN' },
    });
  });

  it('Q-213 a listing that hits the page cap reports truncated', async () => {
    let calls = 0;
    const endless = {
      listCounters: async () => {
        calls += 1;
        return { items: [{ key: `ctl:${calls}`, value: 1n }], cursor: 'more' };
      },
      getCounter: async () => null,
      resetCounter: async () => {},
    };
    const listed = await trackingCountersSource(endless, T.acme).list('ctl:');
    expect(calls).toBe(MAX_COUNTER_PAGES);
    expect(listed).toMatchObject({ truncated: true });
    expect(listed.counters).toHaveLength(MAX_COUNTER_PAGES);
  });

  it('WP-522 WP-503 WP-502 WP-502b WP-504 WP-811 WP-804 WP-822 realSources builds every area that has left the mock world', () => {
    const tracking = createMemoryTrackingStore({ clock });
    const blobs = new MemoryBlobStore({ clock });
    const sources = realSources({
      ...channelDeps(),
      db,
      tracking,
      blobs,
      search: new MemorySearchIndex(),
      snapshots: new MemoryConfigSnapshots(),
      clock,
    })({
      kind: 'user',
      userId: U.ada,
      tenantId: T.acme,
      role: 'admin',
    });
    expect(Object.keys(sources).sort()).toEqual([
      'admin',
      'alerts',
      'archive',
      'bundles',
      'channels',
      'codeLists',
      'counters',
      'grammars',
      'identityProviders',
      'invitations',
      'mappingTests',
      'mappings',
      'partners',
      'routes',
      'rules',
      'runs',
      'stats',
      'webhooks',
    ]);
  });
});
