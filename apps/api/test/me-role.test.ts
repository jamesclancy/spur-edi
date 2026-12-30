import { describe, expect, it } from 'vitest';
import { gql, KEY_IDS, sign, T, testServer, U } from './fakes.ts';

// CR-115 (Q-1039, WP-818): `Me.role` through the real authenticator. Ada is admin of acme and
// viewer of globex; Bob is operator of acme. Every fake key is Ada's (Q-071 caps it by its scopes).

const ME = '{ me { role memberships { role tenant { id } } } }';
const bearer = async (sub = 'sub-ada', email = 'ada@acme.test') => ({
  authorization: `Bearer ${await sign({ sub, email })}`,
});

async function me(
  headers: Record<string, string>,
  setup?: (h: ReturnType<typeof testServer>) => void,
) {
  const server = testServer();
  setup?.(server);
  const { body } = await gql(server.yoga, ME, headers);
  expect(body.errors).toBeUndefined();
  return body.data.me as { role: string | null; memberships: { role: string }[] };
}

describe('CR-115 Me.role through the API', () => {
  it("CR-115 REQ-MCP-007 a viewer key made by an admin reads VIEWER while memberships show the admin's role", async () => {
    const server = testServer();
    const { body } = await gql(server.yoga, ME, {
      authorization: `Bearer ${server.repo.rawKeys.viewerByAdmin}`,
    });
    expect(body.errors).toBeUndefined();
    expect(body.data.me).toEqual({
      role: 'VIEWER',
      memberships: [{ role: 'ADMIN', tenant: { id: T.acme } }],
    });
  });

  it('CR-115 an operator key and an admin key each read their own role', async () => {
    const server = testServer();
    const key = server.repo.keys.find((k) => k.id === KEY_IDS.viewerByAdmin);
    if (key === undefined) throw new Error('fixture key missing');
    key.scopes = ['operator'];
    for (const [raw, role] of [
      [server.repo.rawKeys.viewerByAdmin, 'OPERATOR'],
      [server.repo.rawKeys.adminByAdmin, 'ADMIN'],
    ] as const) {
      const { body } = await gql(server.yoga, ME, { authorization: `Bearer ${raw}` });
      expect(body.data.me.role).toBe(role);
    }
  });

  it('CR-115 a signed-in user reads the role of the tenant the request names', async () => {
    expect((await me({ ...(await bearer()), 'x-spur-tenant': T.acme })).role).toBe('ADMIN');
    expect((await me({ ...(await bearer()), 'x-spur-tenant': T.globex })).role).toBe('VIEWER');
  });

  it('CR-115 Q-070 a user of two tenants reads null before choosing one', async () => {
    const result = await me(await bearer());
    expect(result.role).toBeNull();
    expect(result.memberships.map((m) => m.role).sort()).toEqual(['ADMIN', 'VIEWER']);
  });

  it('CR-115 REQ-SEC-015 a scoped Operator reads OPERATOR', async () => {
    const result = await me(
      { ...(await bearer('sub-bob', 'bob@acme.test')), 'x-spur-tenant': T.acme },
      (s) => s.repo.scopes.set(`${T.acme}:${U.bob}`, ['01940000-0000-7000-8000-00000000f001']),
    );
    expect(result.role).toBe('OPERATOR');
  });

  it("CR-115 REQ-SEC-001 a caller never reads another member's role", async () => {
    // Bob (operator) and Ada (admin) share acme; each reads only their own role.
    const bob = await me({
      ...(await bearer('sub-bob', 'bob@acme.test')),
      'x-spur-tenant': T.acme,
    });
    expect(bob).toEqual({
      role: 'OPERATOR',
      memberships: [{ role: 'OPERATOR', tenant: { id: T.acme } }],
    });
  });
});
