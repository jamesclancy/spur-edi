import { MAX_SCOPE_PARTNERS } from '@spur/db';
import { describe, expect, it } from 'vitest';
import { createAuthenticator, SCOPE_EMPTY_MESSAGE, SCOPE_TOO_LARGE_MESSAGE } from '../src/auth.ts';
import { clock, FakeRepo, FakeUserinfo, sign, T, U, verifier } from './fakes.ts';

// CR-090, REQ-SEC-015 (WP-806 deliverable 2): the API resolves a membership's partner scope at
// authentication, for every request, and puts it in the Principal. Bob is operator of acme.

const P1 = '01940000-0000-7000-8000-00000000f001';
const P2 = '01940000-0000-7000-8000-00000000f002';

function setup() {
  const repo = new FakeRepo();
  const auth = createAuthenticator({
    verifier,
    repo,
    clock,
    userinfo: new FakeUserinfo(),
    profiles: repo,
    mfaPolicy: repo,
  });
  const asBob = async (headers: Record<string, string> = {}) =>
    auth.authenticate(
      new Headers({
        authorization: `Bearer ${await sign({ sub: 'sub-bob', email: 'bob@acme.test' })}`,
        ...headers,
      }),
    );
  return { repo, auth, asBob };
}

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: { message?: string; extensions?: { code?: string } }) => ({
      message: error.message,
      code: error.extensions?.code,
    }),
  );

describe('REQ-SEC-015 scope resolution at authentication', () => {
  it('REQ-SEC-015 WP-806 deliverable 2 a scoped membership puts its partner ids in the Principal', async () => {
    const { repo, asBob } = setup();
    repo.scopes.set(`${T.acme}:${U.bob}`, [P1, P2]);
    const { principal } = await asBob();
    expect(principal).toMatchObject({ tenantId: T.acme, role: 'operator', partnerScope: [P1, P2] });
  });

  it('REQ-SEC-015 WP-806 AC5 an unscoped membership has no partnerScope', async () => {
    const { asBob } = setup();
    const { principal } = await asBob();
    expect(principal).not.toHaveProperty('partnerScope');
    expect(principal.role).toBe('operator');
  });

  it('REQ-SEC-015 CR-090 a scope that resolves to no partner is refused with FORBIDDEN', async () => {
    const { repo, asBob } = setup();
    repo.scopes.set(`${T.acme}:${U.bob}`, []);
    expect(await refusal(asBob())).toEqual({ message: SCOPE_EMPTY_MESSAGE, code: 'FORBIDDEN' });
  });

  it('REQ-SEC-015 CR-090 open point 3 a scope of more than 500 partners is refused with FORBIDDEN', async () => {
    const { repo, asBob } = setup();
    const many = Array.from(
      { length: MAX_SCOPE_PARTNERS + 1 },
      (_, i) => `01940000-0000-7000-8000-${i.toString(16).padStart(12, '0')}`,
    );
    repo.scopes.set(`${T.acme}:${U.bob}`, many);
    expect(await refusal(asBob())).toEqual({ message: SCOPE_TOO_LARGE_MESSAGE, code: 'FORBIDDEN' });
    repo.scopes.set(`${T.acme}:${U.bob}`, many.slice(0, MAX_SCOPE_PARTNERS));
    expect((await asBob()).principal.partnerScope).toHaveLength(MAX_SCOPE_PARTNERS);
  });

  it('REQ-SEC-015 WP-806 AC8 the scope is read again on every request, so a change applies to the next one', async () => {
    const { repo, asBob } = setup();
    repo.scopes.set(`${T.acme}:${U.bob}`, [P1]);
    expect((await asBob()).principal.partnerScope).toEqual([P1]);
    repo.scopes.set(`${T.acme}:${U.bob}`, [P1, P2]);
    expect((await asBob()).principal.partnerScope).toEqual([P1, P2]);
    repo.scopes.delete(`${T.acme}:${U.bob}`);
    expect((await asBob()).principal).not.toHaveProperty('partnerScope');
  });

  it('REQ-SEC-015 REQ-SEC-001 the scope is looked up only in the chosen tenant, and not before one is chosen', async () => {
    const { repo, auth } = setup();
    repo.scopes.set(`${T.globex}:${U.ada}`, [P1]);
    const token = await sign();
    const none = await auth.authenticate(new Headers({ authorization: `Bearer ${token}` }));
    expect(none.principal.tenantId).toBeNull();
    expect(none.principal).not.toHaveProperty('partnerScope');
    const globex = await auth.authenticate(
      new Headers({ authorization: `Bearer ${token}`, 'x-spur-tenant': 'globex' }),
    );
    expect(globex.principal.partnerScope).toEqual([P1]);
    expect(repo.scopeLookups).toEqual([`${T.globex}:${U.ada}`]);
  });

  it('REQ-SEC-015 Q-1037 an API key of a scoped creator acts with the creator’s current scope', async () => {
    const { repo, auth } = setup();
    // Only Operators and Viewers can be scoped (CR-090), so Ada is an operator here.
    repo.memberships = repo.memberships.map((m) =>
      m.tenantId === T.acme && m.userId === U.ada ? { ...m, role: 'operator' } : m,
    );
    repo.scopes.set(`${T.acme}:${U.ada}`, [P2]);
    const key = { 'x-api-key': repo.rawKeys.viewerByAdmin };
    expect((await auth.authenticate(new Headers(key))).principal.partnerScope).toEqual([P2]);
    repo.scopes.set(`${T.acme}:${U.ada}`, []);
    expect(await refusal(auth.authenticate(new Headers(key)))).toEqual({
      message: SCOPE_EMPTY_MESSAGE,
      code: 'FORBIDDEN',
    });
    repo.scopes.delete(`${T.acme}:${U.ada}`);
    expect((await auth.authenticate(new Headers(key))).principal).not.toHaveProperty(
      'partnerScope',
    );
  });
});
