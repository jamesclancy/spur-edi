import { ROLES, type Role } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  counterEntityId,
  decodeCursor,
  encodeCursor,
  keysetConnection,
} from '../src/admin-helpers.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-505 resolvers over the mock sources; the Postgres and tracking sources are covered by
// apps/api/test/admin.int.test.ts.

/** A connection page as the tests read it. */
interface Conn {
  // biome-ignore lint/suspicious/noExplicitAny: nodes are read dynamically in tests
  edges: { node: any }[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

const [acme, globex] = I.tenant as unknown as [string, string];
const counterKey = `ctl:x12:isa:${I.partner[1]}`;

const as = (role: Role | null, world: World = createMockWorld(), tenantId = acme) =>
  createStubContext(world, fixedClock(), { ...STUB_PRINCIPAL, tenantId, role });

/** A world whose acme tenant has `n` extra members. */
function worldWithMembers(n: number): World {
  const world = createMockWorld();
  for (let i = 0; i < n; i += 1) {
    const id = `01940000-0000-7000-8000-${(0x9000 + i).toString(16).padStart(12, '0')}`;
    world.users.push({ id, email: `m${i}@acme.example`, name: null });
    world.memberships.push({ tenantId: acme, userId: id, role: 'viewer' });
  }
  return world;
}

const MEMBERS = `query ($first: Int, $after: String) {
  members(first: $first, after: $after) {
    edges { cursor node { role user { id } tenant { id } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

describe('AC1 REQ-API-002 REQ-SEC-001 members', () => {
  it('REQ-API-002 members pages with default 50 and maximum 200', async () => {
    const world = worldWithMembers(260);
    const ctx = as('admin', world);
    const first = await run(MEMBERS, {}, ctx);
    expect(first.data?.members.edges).toHaveLength(50);
    expect(first.data?.members.pageInfo.hasNextPage).toBe(true);
    const big = await run(MEMBERS, { first: 1000 }, ctx);
    expect(big.data?.members.edges).toHaveLength(200);
  });

  it('REQ-API-002 cursors walk every member once in a stable order', async () => {
    const ctx = as('admin', worldWithMembers(7));
    const seen: string[] = [];
    let after: string | null = null;
    for (;;) {
      const r = await run(MEMBERS, { first: 3, after }, ctx);
      const conn: Conn = r.data?.members;
      seen.push(...conn.edges.map((e: { node: { user: { id: string } } }) => e.node.user.id));
      if (!conn.pageInfo.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    expect(seen).toHaveLength(9);
    expect([...seen].sort()).toEqual(seen);
    expect(new Set(seen).size).toBe(9);
  });

  it('REQ-SEC-001 members lists only the caller tenant', async () => {
    const r = await run(MEMBERS, {}, as('admin', createMockWorld()));
    const tenants = r.data?.members.edges.map((e: { node: { tenant: { id: string } } }) => e.node);
    expect(tenants.every((n: { tenant: { id: string } }) => n.tenant.id === acme)).toBe(true);
  });

  it('REQ-API-004 an unknown cursor is BAD_USER_INPUT', async () => {
    const r = await run(MEMBERS, { after: 'nonsense' }, as('admin'));
    expect(r.errors?.[0]?.extensions.code).toBe('BAD_USER_INPUT');
  });

  it('Q-075 a decodable members cursor without a UUID is BAD_USER_INPUT', async () => {
    const r = await run(MEMBERS, { after: encodeCursor(['not-a-uuid']) }, as('admin'));
    expect(r.errors?.[0]?.extensions.code).toBe('BAD_USER_INPUT');
  });
});

describe('AC2 Q-072 inviteUser and setRole', () => {
  const INVITE = `mutation ($email: String!) {
    inviteUser(email: $email, role: DEVELOPER) {
      membership { role user { id } } errors { code field }
    }
  }`;

  it('CR-089 inviteUser for an unknown email no longer answers USER_NOT_FOUND: it invites by email', async () => {
    const world = createMockWorld();
    const before = JSON.stringify(world.memberships);
    const r = await run(INVITE, { email: 'nobody@acme.example' }, as('admin', world));
    expect(r.data?.inviteUser).toEqual({ membership: null, errors: [] });
    expect(JSON.stringify(world.memberships)).toBe(before);
    expect(world.invitations).toContainEqual(
      expect.objectContaining({ email: 'nobody@acme.example', tenantId: acme }),
    );
  });

  it('Q-072 inviteUser for a user who signed in adds the membership and audits it', async () => {
    const world = createMockWorld();
    // WP-810: the fixture's acme.example is acme's provider domain, which globex never matches at
    // once (identity-provider-binding.test.ts); without that provider the email matches.
    world.identityProviders = {};
    // Otto has an app_user row but no globex membership.
    const r = await run(INVITE, { email: 'OTTO@acme.example' }, as('admin', world, globex));
    expect(r.errors).toBeUndefined();
    expect(r.data?.inviteUser.membership).toEqual({ role: 'DEVELOPER', user: { id: I.user[1] } });
    expect(world.memberships).toContainEqual({
      tenantId: globex,
      userId: I.user[1],
      role: 'developer',
    });
    expect(world.data[globex]?.auditEvents.at(-1)).toMatchObject({
      action: 'inviteUser',
      entityType: 'membership',
      entityId: I.user[1],
      before: null,
      after: { userId: I.user[1], role: 'developer' },
    });
  });

  it.each(['', '   '])(
    'CR-039 REQ-SEC-013 a user without a verified email (stored as empty) is never matched: %j',
    async (email) => {
      const world = createMockWorld();
      const id = '01940000-0000-7000-8000-00000000c039';
      world.users.push({ id, email: '', name: '' });
      const before = JSON.stringify(world.memberships);
      const r = await run(INVITE, { email }, as('admin', world, globex));
      expect(r.data?.inviteUser.membership).toBeNull();
      expect(r.data?.inviteUser.errors).toHaveLength(1);
      expect(r.data?.inviteUser.errors[0].field).toEqual(['email']);
      expect(JSON.stringify(world.memberships)).toBe(before);
    },
  );

  it('REQ-SEC-008 setRole changes the role and audits old and new', async () => {
    const world = createMockWorld();
    const r = await run(
      `mutation ($id: ID!) { setRole(userId: $id, role: VIEWER) { membership { role } } }`,
      { id: I.user[1] },
      as('admin', world),
    );
    expect(r.data?.setRole.membership).toEqual({ role: 'VIEWER' });
    expect(world.data[acme]?.auditEvents.at(-1)).toMatchObject({
      action: 'setRole',
      before: { role: 'operator' },
      after: { role: 'viewer' },
    });
  });

  it('Q-833 REQ-SEC-008 the last admin demoting themselves gets a UserError and nothing is written', async () => {
    const world = createMockWorld();
    const before = JSON.stringify(world.memberships);
    const audits = world.data[acme]?.auditEvents.length;
    const r = await run(
      `mutation ($id: ID!) {
        setRole(userId: $id, role: OPERATOR) { membership { role } errors { field code message } }
      }`,
      { id: I.user[0] },
      as('admin', world),
    );
    expect(r.errors).toBeUndefined();
    expect(r.data?.setRole).toEqual({
      membership: null,
      errors: [
        {
          field: ['role'],
          code: 'CONFIG_INVALID',
          message: 'A tenant must keep at least one admin',
        },
      ],
    });
    expect(JSON.stringify(world.memberships)).toBe(before);
    expect(world.data[acme]?.auditEvents).toHaveLength(audits as number);
  });

  it('Q-833 inviteUser cannot demote the last admin either', async () => {
    const world = createMockWorld();
    const r = await run(
      `mutation { inviteUser(email: "ada@acme.example", role: VIEWER) { membership { role } errors { code } } }`,
      {},
      as('admin', world),
    );
    expect(r.data?.inviteUser).toEqual({ membership: null, errors: [{ code: 'CONFIG_INVALID' }] });
  });

  it('Q-833 with two admins one may be demoted', async () => {
    const world = createMockWorld();
    const promote = await run(
      `mutation ($id: ID!) { setRole(userId: $id, role: ADMIN) { errors { code } } }`,
      { id: I.user[1] },
      as('admin', world),
    );
    expect(promote.data?.setRole.errors).toEqual([]);
    const r = await run(
      `mutation ($id: ID!) { setRole(userId: $id, role: VIEWER) { membership { role } errors { code } } }`,
      { id: I.user[0] },
      as('admin', world),
    );
    expect(r.data?.setRole).toEqual({ membership: { role: 'VIEWER' }, errors: [] });
  });

  it('REQ-SEC-001 setRole for a user who is not a member is NOT_FOUND', async () => {
    const world = createMockWorld();
    const r = await run(
      `mutation ($id: ID!) { setRole(userId: $id, role: ADMIN) { membership { role } } }`,
      { id: I.user[1] },
      as('admin', world, globex),
    );
    expect(r.errors?.[0]?.extensions.code).toBe('NOT_FOUND');
    expect(world.memberships.filter((m) => m.tenantId === globex)).toHaveLength(1);
  });
});

describe('AC3 REQ-SEC-005 Q-071 API keys', () => {
  const CREATE = `mutation ($scopes: [String!]!) {
    createApiKey(name: "CLI", scopes: $scopes) {
      apiKey { id name scopes revokedAt } secret errors { code field }
    }
  }`;

  it('REQ-SEC-005 api key secret shown once, never in apiKeys or the audit', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const r = await run(CREATE, { scopes: ['viewer', 'viewer'] }, ctx);
    const { apiKey, secret } = r.data.createApiKey;
    expect(secret).toMatch(/^spur_/);
    expect(apiKey.scopes).toEqual(['viewer']);
    const listed = await run('{ apiKeys { id name scopes } }', {}, ctx);
    expect(listed.data?.apiKeys.map((k: { id: string }) => k.id)).toContain(apiKey.id);
    expect(JSON.stringify(listed)).not.toContain(secret);
    const audit = world.data[acme]?.auditEvents.at(-1);
    expect(audit).toMatchObject({ action: 'createApiKey', entityId: apiKey.id });
    expect(audit?.after).toEqual({ name: 'CLI', scopes: ['viewer'], revokedAt: null });
    expect(JSON.stringify(world)).not.toContain(secret);
  });

  it.each([
    [['read'], 'unknown scope'],
    [[], 'no scope'],
  ])('Q-071 createApiKey rejects %j (%s) with a UserError', async (scopes) => {
    const r = await run(CREATE, { scopes }, as('admin'));
    expect(r.data?.createApiKey).toMatchObject({ apiKey: null, secret: null });
    expect(r.data?.createApiKey.errors[0]).toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('REQ-SEC-005 revokeApiKey sets revokedAt once and audits it', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const revoke = `mutation ($id: ID!) { revokeApiKey(id: $id) { deletedId } }`;
    const r = await run(revoke, { id: I.apiKey[0] }, ctx);
    expect(r.data?.revokeApiKey.deletedId).toBe(I.apiKey[0]);
    expect(world.data[acme]?.apiKeys[0]?.revokedAt).not.toBeNull();
    const count = world.data[acme]?.auditEvents.length;
    await run(revoke, { id: I.apiKey[0] }, ctx);
    expect(world.data[acme]?.auditEvents.length).toBe(count);
  });

  it('REQ-SEC-001 revoking a key of another tenant is NOT_FOUND', async () => {
    const r = await run(
      `mutation ($id: ID!) { revokeApiKey(id: $id) { deletedId } }`,
      { id: I.apiKey[0] },
      as('admin', createMockWorld(), globex),
    );
    expect(r.errors?.[0]?.extensions.code).toBe('NOT_FOUND');
  });
});

describe('AC4 REQ-SEC-008 auditEvents', () => {
  const AUDIT = `query ($filter: AuditFilter, $first: Int, $after: String) {
    auditEvents(filter: $filter, first: $first, after: $after) {
      edges { node { id action at } } pageInfo { hasNextPage endCursor }
    }
  }`;

  it('REQ-SEC-008 auditEvents pages newest first in a stable order', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    for (let i = 0; i < 5; i += 1) {
      await run(
        `mutation { setRole(userId: "${I.user[1]}", role: VIEWER) { errors { code } } }`,
        {},
        ctx,
      );
    }
    const ids: string[] = [];
    let after: string | null = null;
    for (;;) {
      const r = await run(AUDIT, { first: 2, after }, ctx);
      const conn: Conn = r.data?.auditEvents;
      ids.push(...conn.edges.map((e: { node: { id: string } }) => e.node.id));
      if (!conn.pageInfo.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    // The fixture event is the oldest.
    expect(ids.at(-1)).toBe(I.auditEvent[0]);
  });

  it.each([[['not-a-date', I.user[0] as string]], [['2026-12-21T00:00:00.000Z', 'not-a-uuid']]])(
    'Q-075 a forged auditEvents cursor %j is BAD_USER_INPUT',
    async (parts) => {
      const r = await run(AUDIT, { after: encodeCursor(parts) }, as('admin'));
      expect(r.errors?.[0]?.extensions.code).toBe('BAD_USER_INPUT');
    },
  );

  it.each([
    [{ entityId: 'not-a-uuid' }],
    [{ actorId: 'x' }],
    [{ from: '2026-12-22T00:00:00Z', to: '2026-12-21T00:00:00Z' }],
  ])('REQ-API-004 auditEvents rejects filter %j with BAD_USER_INPUT', async (filter) => {
    const r = await run(AUDIT, { filter }, as('admin'));
    expect(r.errors?.[0]?.extensions.code).toBe('BAD_USER_INPUT');
  });
});

describe('AC5 REQ-CNT-002 counters', () => {
  const RESET = `mutation ($key: String!, $confirm: String!) {
    resetCounter(key: $key, value: 7, confirm: $confirm) {
      counter { key value } errors { code field }
    }
  }`;

  it('REQ-CNT-002 a wrong confirm returns a UserError and leaves the counter unchanged', async () => {
    const world = createMockWorld();
    const r = await run(RESET, { key: counterKey, confirm: 'ctl:x12' }, as('admin', world));
    expect(r.data?.resetCounter).toEqual({
      counter: null,
      errors: [{ code: 'CONFIG_INVALID', field: ['confirm'] }],
    });
    expect(world.data[acme]?.counters.find((c) => c.key === counterKey)?.value).toBe('4294967296');
  });

  it('REQ-CNT-002 the right confirm sets the value and audits old and new', async () => {
    const world = createMockWorld();
    const r = await run(RESET, { key: counterKey, confirm: counterKey }, as('admin', world));
    expect(r.data?.resetCounter.counter).toEqual({ key: counterKey, value: '7' });
    expect(world.data[acme]?.auditEvents.at(-1)).toMatchObject({
      action: 'resetCounter',
      entityType: 'counter',
      entityId: counterEntityId(acme, counterKey),
      before: { key: counterKey, value: '4294967296' },
      after: { key: counterKey, value: '7' },
    });
  });

  it('Q-213 a truncated counters listing is logged without keys or values', async () => {
    const ctx = as('developer');
    const warnings: { message: string; data?: Record<string, unknown> }[] = [];
    ctx.log = { info() {}, error() {}, warn: (message, data) => warnings.push({ message, data }) };
    ctx.sources.counters = {
      ...ctx.sources.counters,
      list: async () => ({ counters: [{ key: 'ctl:a', value: '1' }], truncated: true }),
    };
    const r = await run('{ counters(prefix: "ctl:") { key } }', {}, ctx);
    expect(r.data?.counters).toEqual([{ key: 'ctl:a' }]);
    expect(warnings).toEqual([
      { message: 'counters listing truncated', data: { returned: 1, prefixLength: 4 } },
    ]);
  });

  it('REQ-CNT-002 resetting a counter that does not exist is NOT_FOUND', async () => {
    const r = await run(RESET, { key: 'missing', confirm: 'missing' }, as('admin'));
    expect(r.errors?.[0]?.extensions.code).toBe('NOT_FOUND');
  });

  it.each(ROLES)('REQ-CNT-002 Q-225 a %s reads counters', async (role) => {
    const r = await run('{ counters(prefix: "ctl:") { key value } }', {}, as(role));
    expect(r.errors).toBeUndefined();
    expect(r.data?.counters).toHaveLength(2);
  });

  it.each(ROLES.map((role) => [role, role === 'admin'] as const))(
    'REQ-CNT-002 Q-225 resetCounter as %s allowed=%s',
    async (role, allowed) => {
      const r = await run(RESET, { key: counterKey, confirm: counterKey }, as(role));
      if (allowed) expect(r.data?.resetCounter.errors).toEqual([]);
      else expect(r.errors?.[0]?.extensions.code).toBe('FORBIDDEN');
    },
  );
});

describe('AC10 section 15 every admin mutation is admin-only', () => {
  const MUTATIONS = [
    `mutation { inviteUser(email: "otto@acme.example", role: VIEWER) { errors { code } } }`,
    `mutation { setRole(userId: "${I.user[1]}", role: VIEWER) { errors { code } } }`,
    `mutation { createApiKey(name: "k", scopes: ["viewer"]) { secret } }`,
    `mutation { revokeApiKey(id: "${I.apiKey[0]}") { deletedId } }`,
    `mutation { resetCounter(key: "${counterKey}", value: 1, confirm: "${counterKey}") { errors { code } } }`,
    '{ members { edges { node { role } } } }',
    '{ apiKeys { id } }',
    '{ auditEvents { edges { node { id } } } }',
  ];
  const cases = (['developer', 'operator', 'viewer'] as const).flatMap((role) =>
    MUTATIONS.map((m) => [role, m] as const),
  );
  it.each(cases)('section 15 as %s: %s is FORBIDDEN', async (role, document) => {
    const world = createMockWorld();
    const before = JSON.stringify(world);
    const r = await run(document, {}, as(role, world));
    expect(r.errors?.[0]?.extensions.code).toBe('FORBIDDEN');
    expect(JSON.stringify(world)).toBe(before);
  });
});

describe('WP-505 helpers', () => {
  it('REQ-CON-007 counterEntityId is a deterministic UUIDv5 per tenant and key', () => {
    const id = counterEntityId(acme, 'ctl:a');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(counterEntityId(acme.toUpperCase(), 'ctl:a')).toBe(id);
    expect(counterEntityId(globex, 'ctl:a')).not.toBe(id);
  });

  it('REQ-API-002 cursors are opaque and round-trip', () => {
    const cursor = encodeCursor(['2026-12-21T00:00:00.000Z', I.user[0] as string]);
    expect(cursor).not.toContain('2026');
    expect(decodeCursor(cursor, 2)).toEqual(['2026-12-21T00:00:00.000Z', I.user[0]]);
    expect(decodeCursor(cursor, 1)).toBeNull();
    expect(decodeCursor('%%%', 1)).toBeNull();
    expect(keysetConnection({ items: [], hasNextPage: false }, String).pageInfo).toEqual({
      hasNextPage: false,
      hasPreviousPage: false,
      startCursor: null,
      endCursor: null,
    });
  });
});
