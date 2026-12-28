import { type ClockLike, ROLES, type Role } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { mfaRequired } from '../src/errors.ts';
import { createMockWorld, FIXTURE_NOW, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { MFA_LOCKOUT_MESSAGE } from '../src/schema/admin.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// CR-041 over the mock sources; the Postgres source and the per-request check are covered by
// apps/api/test/tenant-mfa.int.test.ts and apps/api/test/auth-mfa.test.ts.

const [acme, globex] = I.tenant as unknown as [string, string];

const as = (
  role: Role,
  options: {
    mfa?: boolean | undefined;
    world?: World;
    tenantId?: string;
    kind?: 'user' | 'api-key';
    clock?: ClockLike;
  } = {},
) =>
  createStubContext(options.world ?? createMockWorld(), options.clock ?? fixedClock(), {
    ...STUB_PRINCIPAL,
    kind: options.kind ?? 'user',
    tenantId: options.tenantId ?? acme,
    role,
    ...(options.mfa === undefined ? {} : { mfa: options.mfa }),
  });

const SET = `mutation ($required: Boolean!) {
  setTenantMfaRequired(required: $required) {
    tenant { id mfaRequired }
    errors { field code message }
  }
}`;
const MINE = '{ me { memberships { tenant { id mfaRequired } } } }';
const AUDIT = `{ auditEvents(filter: { action: "setTenantMfaRequired" }) {
  edges { node { action entityType entityId before after } }
} }`;

const mfaOf = async (world: World) => {
  const result = await run(MINE, {}, as('admin', { world }));
  return Object.fromEntries(
    result.data?.me.memberships.map((m: { tenant: { id: string; mfaRequired: boolean } }) => [
      m.tenant.id,
      m.tenant.mfaRequired,
    ]),
  );
};

describe('CR-041 setTenantMfaRequired and Tenant.mfaRequired', () => {
  it('WP-711 AC5 Tenant.mfaRequired reads false for a tenant with no setting', async () => {
    expect(await mfaOf(createMockWorld())).toEqual({ [acme]: false, [globex]: false });
  });

  it('WP-711 AC3 REQ-SEC-002 an admin whose session lacks MFA cannot turn it on: a UserError, nothing changes', async () => {
    for (const mfa of [undefined, false]) {
      const world = createMockWorld();
      const result = await run(SET, { required: true }, as('admin', { world, mfa }));
      expect(result.errors).toBeUndefined();
      expect(result.data?.setTenantMfaRequired).toEqual({
        tenant: null,
        errors: [{ field: ['required'], code: 'MFA_REQUIRED', message: MFA_LOCKOUT_MESSAGE }],
      });
      expect((await mfaOf(world))[acme]).toBe(false);
      const audit = await run(AUDIT, {}, as('admin', { world }));
      expect(audit.data?.auditEvents.edges).toEqual([]);
    }
  });

  it('WP-711 AC3 REQ-SEC-005 an admin API key cannot turn it on either', async () => {
    const result = await run(SET, { required: true }, as('admin', { kind: 'api-key' }));
    expect(result.data?.setTenantMfaRequired.errors[0].code).toBe('MFA_REQUIRED');
  });

  it('WP-711 AC3 REQ-SEC-008 an admin with MFA turns it on, and the audit event has before and after', async () => {
    const world = createMockWorld();
    const result = await run(SET, { required: true }, as('admin', { world, mfa: true }));
    expect(result.data?.setTenantMfaRequired).toEqual({
      tenant: { id: acme, mfaRequired: true },
      errors: [],
    });
    const audit = await run(AUDIT, {}, as('admin', { world }));
    expect(audit.data?.auditEvents.edges.map((e: { node: unknown }) => e.node)).toEqual([
      {
        action: 'setTenantMfaRequired',
        entityType: 'tenant',
        entityId: acme,
        before: { mfaRequired: false },
        after: { mfaRequired: true },
      },
    ]);
  });

  it('WP-711 AC3 turning it off needs no MFA session and is audited', async () => {
    // The two changes happen a minute apart: under one fixed instant both audit rows share `at`,
    // and the newest-first order then falls to the random bits of their UUIDv7 ids.
    const later = fixedClock(new Date(Date.parse(FIXTURE_NOW) + 60_000).toISOString());
    const world = createMockWorld();
    await run(SET, { required: true }, as('admin', { world, mfa: true }));
    const off = await run(SET, { required: false }, as('admin', { world, clock: later }));
    expect(off.data?.setTenantMfaRequired.tenant).toEqual({ id: acme, mfaRequired: false });
    expect((await mfaOf(world))[acme]).toBe(false);
    const audit = await run(AUDIT, {}, as('admin', { world }));
    expect(
      audit.data?.auditEvents.edges.map((e: { node: { before: unknown; after: unknown } }) => [
        e.node.before,
        e.node.after,
      ]),
    ).toEqual([
      [{ mfaRequired: true }, { mfaRequired: false }],
      [{ mfaRequired: false }, { mfaRequired: true }],
    ]);
  });

  it('WP-711 AC4 section 15 non-admin roles get FORBIDDEN from the mutation', async () => {
    for (const role of ROLES.filter((r) => r !== 'admin')) {
      const world = createMockWorld();
      const result = await run(SET, { required: false }, as(role, { world, mfa: true }));
      expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
      expect(result.data?.setTenantMfaRequired ?? null).toBeNull();
      expect(world.tenants.every((t) => t.mfaRequired === undefined)).toBe(true);
    }
  });

  it('WP-711 AC8 REQ-SEC-001 the setting of one tenant never changes another', async () => {
    const world = createMockWorld();
    await run(SET, { required: true }, as('admin', { world, mfa: true }));
    expect(await mfaOf(world)).toEqual({ [acme]: true, [globex]: false });
  });

  it('CR-041 section 5 the refusal is FORBIDDEN with reason MFA_REQUIRED and the CR message', () => {
    const error = mfaRequired();
    expect(error.extensions).toMatchObject({ code: 'FORBIDDEN', reason: 'MFA_REQUIRED' });
    expect(error.message).toBe(
      'This tenant requires multi-factor sign-in. Turn on MFA and sign in again.',
    );
  });
});
