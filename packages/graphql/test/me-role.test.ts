import { isObjectType } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { Principal } from '../src/builder.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import { schema } from '../src/schema/index.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// CR-115 (Q-1039, WP-818): `Me.role` is the role the API checks the caller against in the
// request's tenant, read from the request's own principal only.

const [acme, globex] = I.tenant;
const ME = '{ me { role memberships { role tenant { id } } } }';

async function me(principal: Partial<Principal>) {
  const ctx = createStubContext(createMockWorld(), fixedClock(), {
    ...STUB_PRINCIPAL,
    ...principal,
  });
  const result = await run(ME, {}, ctx);
  expect(result.errors).toBeUndefined();
  return result.data.me as { role: string | null; memberships: { role: string }[] };
}

describe('CR-115 Me.role', () => {
  it("CR-115 REQ-MCP-007 a viewer key made by an admin reads VIEWER, not its creator's role", async () => {
    const result = await me({ kind: 'api-key', apiKeyId: I.apiKey[0], role: 'viewer' });
    expect(result.role).toBe('VIEWER');
    // `memberships` holds the creator's role, which is why CR-115 adds the field.
    expect(result.memberships.map((m) => m.role)).toContain('ADMIN');
  });

  it('CR-115 a signed-in user reads the role of the tenant the request names', async () => {
    expect((await me({ tenantId: acme, role: 'admin' })).role).toBe('ADMIN');
    expect((await me({ tenantId: globex, role: 'viewer' })).role).toBe('VIEWER');
  });

  it('CR-115 Q-070 the role is null before a tenant is chosen', async () => {
    expect((await me({ tenantId: null, role: null })).role).toBeNull();
    // A role without a tenant is never shown.
    expect((await me({ tenantId: null, role: 'admin' })).role).toBeNull();
  });

  it('CR-115 REQ-SEC-015 a scoped Operator reads OPERATOR', async () => {
    const result = await me({ role: 'operator', partnerScope: [I.partner[1] as string] });
    expect(result.role).toBe('OPERATOR');
  });

  it("CR-115 REQ-SEC-001 the field takes no argument and never shows another principal's role", async () => {
    const type = schema.getType('Me');
    const role = isObjectType(type) ? type.getFields().role : undefined;
    expect(role?.args).toEqual([]);
    expect(String(role?.type)).toBe('Role');
    // Otto is an operator of acme; a viewer principal of acme still reads its own role.
    const result = await me({ userId: I.user[0], tenantId: acme, role: 'viewer' });
    expect(result.role).toBe('VIEWER');
    const argued = await run('{ me { role(userId: "x") } }');
    expect(argued.errors?.[0]?.message).toMatch(/Unknown argument/);
  });
});
