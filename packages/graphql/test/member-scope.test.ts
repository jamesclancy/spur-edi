import { buildSchema } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { Principal } from '../src/builder.ts';
import { hashInvitationToken, newInvitationToken } from '../src/invitations.ts';
import { createMockWorld, FIXTURE_NOW, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import { mockOperations } from '../src/mocks/operations.ts';
import type { World } from '../src/records.ts';
import { schema } from '../src/schema/index.ts';
import { SCOPED_ACTION_MESSAGE, SCOPED_FIELD_MESSAGE } from '../src/scope.ts';
import { ROOT_SCOPE_CLASSES, staleScopeClasses, unclassifiedFields } from '../src/scope-fields.ts';
import { emitSdl } from '../src/sdl.ts';
import { createStubContext, fixedClock } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// REQ-SEC-015, CR-090, Q-966 (WP-807): config paths of partner-scoped principals, the
// `setMemberScope` mutation, scoped invitations and the schema walk, over the mock world.

const [ada, otto] = I.user;
const [acme] = I.tenant;
const [self, globex, initech] = I.partner;
const [retail] = I.partnerGroup;

/** A principal of acme; `scope` makes it partner-scoped. */
const principal = (role: Principal['role'], scope?: string[], userId = otto): Principal => ({
  kind: 'user',
  userId,
  tenantId: acme,
  role,
  ...(scope === undefined ? {} : { partnerScope: scope }),
});
const ctx = (p: Principal, world: World = createMockWorld()) =>
  createStubContext(world, fixedClock(), p);
const scopedViewer = (world?: World) => ctx(principal('viewer', [globex]), world);
const codeOf = (r: { errors?: readonly { extensions?: Record<string, unknown> }[] }) =>
  r.errors?.map((e) => e.extensions?.code);

describe('REQ-SEC-015 WP-807 AC5 the schema walk', () => {
  it('REQ-SEC-015 WP-807 AC5 classifies every query, mutation and reachable object field', () => {
    expect(unclassifiedFields(schema)).toEqual([]);
    expect(staleScopeClasses(schema)).toEqual([]);
    // The emitted SDL is the contract the API serves; it walks the same.
    expect(unclassifiedFields(buildSchema(emitSdl()))).toEqual([]);
  });

  it('REQ-SEC-015 WP-807 AC5 an unclassified field added to the SDL makes the walk fail', () => {
    const fixture = buildSchema(`${emitSdl()}
      extend type Query { partnerSecrets: [String!]! }
      extend type Mutation { wipePartners: Boolean! }
      extend type Partner { defaultRoute: Route }`);
    expect(unclassifiedFields(fixture)).toEqual([
      'Query.partnerSecrets',
      'Mutation.wipePartners',
      'Partner.defaultRoute',
    ]);
  });

  it('REQ-SEC-015 WP-807 AC5 a class for a field the schema lacks is stale', () => {
    const fixture = buildSchema(emitSdl().replace(/^ {2}counters\(.*$/m, ''));
    expect(staleScopeClasses(fixture)).toEqual(['Query.counters']);
  });
});

const operations = mockOperations(schema);
const forbiddenOps = operations.filter(
  (o) =>
    ROOT_SCOPE_CLASSES[`${o.kind === 'query' ? 'Query' : 'Mutation'}.${o.field}`] === 'forbidden',
);

describe('REQ-SEC-015 WP-807 AC2 every forbidden field refuses a scoped principal', () => {
  it('WP-807 AC2 the walk covers the config, counter, audit and admin fields AC2 names', () => {
    const names = forbiddenOps.map((o) => o.field);
    for (const field of [
      'channels',
      'routes',
      'translationRules',
      'grammars',
      'mappings',
      'codeLists',
      'counters',
      'auditEvents',
      'members',
      'apiKeys',
      'runs',
      'run',
    ]) {
      expect(names).toContain(field);
    }
  });

  it.each(forbiddenOps.map((o) => [o.field, o] as const))(
    'REQ-SEC-015 WP-807 AC2 %s answers FORBIDDEN to a scoped operator, writing nothing',
    async (_, op) => {
      const world = createMockWorld();
      const before = JSON.stringify(world);
      // An admin-shaped role never reaches the field: the scope refusal comes first.
      const r = await run(op.document, op.variables, ctx(principal('operator', [globex]), world));
      const action = ['runRoute', 'submitInbound'].includes(op.field);
      expect(r.errors?.[0]?.message).toBe(action ? SCOPED_ACTION_MESSAGE : SCOPED_FIELD_MESSAGE);
      expect(codeOf(r)).toEqual(['FORBIDDEN']);
      expect(JSON.stringify(world)).toBe(before);
    },
  );
});

describe('REQ-SEC-015 WP-807 AC2 partners of a scoped viewer', () => {
  const PARTNERS = `{ partners(first: 50) { edges { node { id code
    identifiers { value } envelopeProfiles { id } groups { id members { id } } } } } }`;

  it('REQ-SEC-015 WP-807 AC2 partners lists only in-scope partners with their profiles', async () => {
    const r = await run(PARTNERS, {}, scopedViewer());
    expect(r.errors).toBeUndefined();
    expect(r.data?.partners.edges).toEqual([
      {
        node: {
          id: globex,
          code: 'GLOBEX',
          identifiers: expect.any(Array),
          envelopeProfiles: [{ id: I.envelopeProfile[0] }],
          // RETAIL also holds Initech, outside the scope, so it is not shown.
          groups: [],
        },
      },
    ]);
    const wider = await run(PARTNERS, {}, ctx(principal('viewer', [globex, initech])));
    const nodes = wider.data?.partners.edges.map((e: { node: unknown }) => e.node);
    expect(nodes.map((n: { id: string }) => n.id).sort()).toEqual([globex, initech].sort());
    expect(nodes[0].groups).toEqual([{ id: retail, members: expect.any(Array) }]);
  });

  it('REQ-SEC-015 WP-807 AC2 partner(id) of another partner answers as another tenant’s id', async () => {
    const PARTNER = 'query ($id: ID!) { partner(id: $id) { id } }';
    const theirs = await run(PARTNER, { id: I.partner[3] }, scopedViewer());
    for (const id of [self, initech]) {
      const mine = await run(PARTNER, { id }, scopedViewer());
      expect(mine).toEqual(theirs);
      expect(mine.data?.partner).toBeNull();
    }
    expect((await run(PARTNER, { id: globex }, scopedViewer())).data?.partner).toEqual({
      id: globex,
    });
  });

  it('REQ-SEC-015 WP-807 AC2 a filter and paging apply to the scoped set', async () => {
    const PAGE = `query ($f: PartnerFilter) { partners(first: 1, filter: $f) {
      edges { node { id } } pageInfo { hasNextPage } } }`;
    const two = ctx(principal('viewer', [globex, self]));
    const first = await run(PAGE, {}, two);
    expect(first.data?.partners.pageInfo.hasNextPage).toBe(true);
    const selfOnly = await run(PAGE, { f: { isSelf: true } }, two);
    expect(selfOnly.data?.partners.edges).toEqual([{ node: { id: self } }]);
    const none = await run(PAGE, { f: { groupId: retail, isSelf: true } }, two);
    expect(none.data?.partners.edges).toEqual([]);
  });
});

describe('REQ-SEC-015 WP-807 runs and config read from an artifact (WP-806 follow-up)', () => {
  const ARTIFACT = (selection: string) =>
    `query ($id: ID!) { artifact(id: $id) { id ${selection} } }`;

  it('REQ-SEC-015 WP-807 Artifact.route, channel, mappingVersion and Run.route and counts are FORBIDDEN', async () => {
    const world = createMockWorld();
    const doc = world.data[acme]?.artifacts.find((a) => a.fromPartnerId === globex);
    if (doc === undefined) throw new Error('no artifact of globex');
    const id = doc.id;
    for (const selection of [
      'route { id }',
      'channel { id }',
      'mappingVersion { id }',
      'run { id route { id } }',
      'run { id counts { ok } }',
    ]) {
      const r = await run(ARTIFACT(selection), { id }, scopedViewer(world));
      expect(r.errors?.[0]?.message).toBe(SCOPED_FIELD_MESSAGE);
      expect(codeOf(r)?.[0]).toBe('FORBIDDEN');
      const unscoped = await run(ARTIFACT(selection), { id }, ctx(principal('viewer'), world));
      expect(unscoped.errors).toBeUndefined();
    }
    const ok = await run(
      ARTIFACT('run { id status } fromPartner { id }'),
      { id },
      scopedViewer(world),
    );
    expect(ok.errors).toBeUndefined();
    expect(ok.data?.artifact).toMatchObject({ id, fromPartner: { id: globex } });
  });
});

const SET_SCOPE = `mutation ($userId: ID!, $scope: MembershipScopeInput) {
  setMemberScope(userId: $userId, scope: $scope) {
    membership { role scope { partners { id } partnerGroups { id } } }
    errors { field code message } } }`;
const admin = (world: World) => ctx(principal('admin', undefined, ada), world);
const audits = (world: World, action: string) =>
  (world.data[acme]?.auditEvents ?? []).filter((e) => e.action === action);

describe('REQ-SEC-015 REQ-SEC-008 WP-807 AC1 setMemberScope', () => {
  it('REQ-SEC-015 REQ-SEC-008 WP-807 AC1 stores an operator’s scope, audits before and after, and clears it', async () => {
    const world = createMockWorld();
    const scope = { partnerIds: [globex.toUpperCase()], partnerGroupIds: [retail] };
    const r = await run(SET_SCOPE, { userId: otto, scope }, admin(world));
    expect(r.errors).toBeUndefined();
    expect(r.data?.setMemberScope).toEqual({
      membership: {
        role: 'OPERATOR',
        scope: { partners: [{ id: globex }], partnerGroups: [{ id: retail }] },
      },
      errors: [],
    });
    const stored = { partnerIds: [globex], partnerGroupIds: [retail] };
    expect(world.memberships.find((m) => m.userId === otto)?.scope).toEqual(stored);
    expect(audits(world, 'setMemberScope').at(-1)).toMatchObject({
      actorId: ada,
      entityType: 'membership',
      entityId: otto,
      before: { userId: otto, role: 'operator', scope: null },
      after: { userId: otto, role: 'operator', scope: stored },
    });
    const cleared = await run(SET_SCOPE, { userId: otto, scope: null }, admin(world));
    expect(cleared.data?.setMemberScope.membership).toEqual({ role: 'OPERATOR', scope: null });
    expect(audits(world, 'setMemberScope').at(-1)).toMatchObject({
      before: { scope: stored },
      after: { scope: null },
    });
  });

  it('REQ-SEC-015 WP-807 AC1 an Admin or Developer answers a UserError and nothing changes', async () => {
    for (const role of ['admin', 'developer'] as const) {
      const world = createMockWorld();
      const member = world.memberships.find((m) => m.userId === otto);
      if (member === undefined) throw new Error('no otto');
      member.role = role;
      const r = await run(
        SET_SCOPE,
        { userId: otto, scope: { partnerIds: [globex] } },
        admin(world),
      );
      expect(r.data?.setMemberScope).toEqual({
        membership: null,
        errors: [
          {
            field: ['scope'],
            code: 'CONFIG_INVALID',
            message: 'Only an operator or viewer membership can have a partner scope',
          },
        ],
      });
      expect(member.scope ?? null).toBeNull();
      expect(audits(world, 'setMemberScope')).toEqual([]);
    }
  });

  it('REQ-SEC-015 REQ-SEC-001 WP-807 AC1 unknown, other-tenant and empty scopes are UserErrors', async () => {
    const world = createMockWorld();
    const cases: [unknown, { field: string[]; code: string }][] = [
      [{ partnerIds: [I.partner[3]] }, { field: ['scope', 'partnerIds'], code: 'NOT_FOUND' }],
      [{ partnerGroupIds: [globex] }, { field: ['scope', 'partnerGroupIds'], code: 'NOT_FOUND' }],
      [{ partnerIds: [] }, { field: ['scope'], code: 'CONFIG_INVALID' }],
      [
        { partnerIds: ['not-a-uuid'] },
        { field: ['scope', 'partnerIds', '0'], code: 'CONFIG_INVALID' },
      ],
      // A group with no members reaches no partner.
      [{ partnerGroupIds: [I.partnerGroup[1]] }, { field: ['scope'], code: 'CONFIG_INVALID' }],
    ];
    for (const [scope, error] of cases) {
      const r = await run(SET_SCOPE, { userId: otto, scope }, admin(world));
      expect(r.data?.setMemberScope.membership).toBeNull();
      expect(r.data?.setMemberScope.errors[0]).toMatchObject(error);
    }
    expect(audits(world, 'setMemberScope')).toEqual([]);
  });

  it('REQ-SEC-001 WP-807 AC1 a user who is not a member answers NOT_FOUND', async () => {
    const r = await run(
      SET_SCOPE,
      { userId: I.user[0].replace(/.$/, '9'), scope: null },
      admin(createMockWorld()),
    );
    expect(codeOf(r)).toEqual(['NOT_FOUND']);
  });

  it('REQ-SEC-015 WP-807 AC1 me shows the scope of the chosen tenant’s membership', async () => {
    const world = createMockWorld();
    await run(SET_SCOPE, { userId: otto, scope: { partnerIds: [globex] } }, admin(world));
    const ME = '{ me { memberships { role scope { partners { id code } } } } }';
    const r = await run(ME, {}, ctx(principal('operator', [globex]), world));
    expect(r.errors).toBeUndefined();
    expect(r.data?.me.memberships).toEqual([
      { role: 'OPERATOR', scope: { partners: [{ id: globex, code: 'GLOBEX' }] } },
    ]);
  });
});

describe('REQ-SEC-015 REQ-SEC-014 WP-807 AC4 invitations with a scope', () => {
  const INVITE = `mutation ($email: String!, $role: Role!, $scope: MembershipScopeInput) {
    inviteUser(email: $email, role: $role, scope: $scope) {
      invitation { id scope { partners { id } } } membership { role scope { partners { id } } }
      errors { field code } } }`;

  it('REQ-SEC-015 WP-807 AC4 an invitation stores its scope and the accepted membership is scoped', async () => {
    const world = createMockWorld();
    const r = await run(
      INVITE,
      { email: 'newbie@example.test', role: 'VIEWER', scope: { partnerIds: [globex] } },
      admin(world),
    );
    expect(r.errors).toBeUndefined();
    expect(r.data?.inviteUser.invitation.scope).toEqual({ partners: [{ id: globex }] });
    const row = (world.invitations ?? []).find((i) => i.email === 'newbie@example.test');
    expect(row?.scope).toEqual({ partnerIds: [globex], partnerGroupIds: [] });
    expect(audits(world, 'inviteUser').at(-1)?.after).toMatchObject({
      scope: { partnerIds: [globex], partnerGroupIds: [] },
    });
  });

  it('REQ-SEC-015 REQ-SEC-014 WP-807 AC4 accepting a scoped invitation produces a scoped membership', async () => {
    const world = createMockWorld();
    const newbie = I.user[0].replace(/.$/, '8');
    world.users.push({ id: newbie, email: 'newbie@example.test', name: 'Newbie' });
    const token = newInvitationToken();
    const scope = { partnerIds: [globex], partnerGroupIds: [] };
    world.invitations = [
      {
        id: 'fe000000-0000-4000-8000-000000000001',
        tenantId: acme,
        email: 'newbie@example.test',
        role: 'viewer',
        scope,
        invitedById: ada,
        createdAt: FIXTURE_NOW,
        expiresAt: '2027-12-31T00:00:00.000Z',
        tokenHash: hashInvitationToken(token),
        acceptedAt: null,
        revokedAt: null,
      },
    ];
    const ACCEPT = `mutation ($token: String!) { acceptInvitation(token: $token) {
      membership { role scope { partners { id } } } errors { code } } }`;
    const as = { kind: 'user', userId: newbie, tenantId: null, role: null } as const;
    const r = await run(ACCEPT, { token }, ctx(as, world));
    expect(r.errors).toBeUndefined();
    // Read outside the tenant, the scope is shown with no records (Q-1042).
    expect(r.data?.acceptInvitation.membership).toEqual({
      role: 'VIEWER',
      scope: { partners: [] },
    });
    expect(world.memberships.find((m) => m.userId === newbie)?.scope).toEqual(scope);
  });

  it('REQ-SEC-015 Q-1042 WP-807 AC4 an invite without a scope keeps an existing member’s scope', async () => {
    const world = createMockWorld();
    await run(SET_SCOPE, { userId: otto, scope: { partnerIds: [globex] } }, admin(world));
    for (const scope of [undefined, null]) {
      const r = await run(
        INVITE,
        { email: 'otto@acme.example', role: 'VIEWER', ...(scope === undefined ? {} : { scope }) },
        admin(world),
      );
      expect(r.errors).toBeUndefined();
      expect(r.data?.inviteUser.membership).toEqual({
        role: 'VIEWER',
        scope: { partners: [{ id: globex }] },
      });
      expect(world.memberships.find((m) => m.userId === otto)?.scope).toEqual({
        partnerIds: [globex],
        partnerGroupIds: [],
      });
    }
  });

  it('REQ-SEC-015 WP-807 AC4 an existing user gets the scope with the membership', async () => {
    const world = createMockWorld();
    world.users.push({ id: I.user[0].replace(/.$/, '7'), email: 'kim@example.test', name: 'Kim' });
    const r = await run(
      INVITE,
      { email: 'kim@example.test', role: 'OPERATOR', scope: { partnerGroupIds: [retail] } },
      admin(world),
    );
    expect(r.errors).toBeUndefined();
    expect(r.data?.inviteUser.membership).toEqual({ role: 'OPERATOR', scope: { partners: [] } });
    const added = world.memberships.find((m) => m.userId === I.user[0].replace(/.$/, '7'));
    expect(added?.scope).toEqual({ partnerIds: [], partnerGroupIds: [retail] });
  });

  it('REQ-SEC-015 WP-807 AC4 a scope with the Admin or Developer role is a UserError, nothing stored', async () => {
    const world = createMockWorld();
    for (const role of ['ADMIN', 'DEVELOPER']) {
      const r = await run(
        INVITE,
        { email: 'boss@example.test', role, scope: { partnerIds: [globex] } },
        admin(world),
      );
      expect(r.data?.inviteUser.errors).toEqual([{ field: ['scope'], code: 'CONFIG_INVALID' }]);
    }
    expect((world.invitations ?? []).some((i) => i.email === 'boss@example.test')).toBe(false);
  });
});
