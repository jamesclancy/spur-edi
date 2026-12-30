import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  refusedConfigAreas,
  SCOPED_FIELD_MESSAGE,
  scopeActionsSource,
  scopePartnersSource,
  scopeRunsSource,
  scopeSources,
  scopeStatsSource,
  standInId,
} from '../src/scope.ts';
import type {
  ActionsSource,
  PartnersSource,
  RunsSource,
  Sources,
  StatsSource,
} from '../src/sources/index.ts';

// REQ-SEC-015 (WP-806 review): the scope wrappers list every member of the areas they wrap and
// spread nothing, so a member added to an area interface fails to compile until the wrapper
// classifies it (the `Exhaustive` type), and the lists below pin what each wrapper returns. A
// later package that adds a source method (WP-839's payload reads, for example) adds it here
// and decides in scope.ts how a scoped principal reaches it.

const RUNS = [
  'traceNodeCap',
  'getRuns',
  'listRuns',
  'getArtifacts',
  'childrenOf',
  'searchArtifacts',
  'eventsOf',
  'tree',
  'downloadUrl',
] as const;
const ACTIONS = [
  'runRoute',
  'submitInbound',
  'retryArtifacts',
  'reprocessArtifacts',
  'resendArtifacts',
  'discardArtifacts',
] as const;
const STATS = ['read'] as const;
const PARTNERS = [
  'getPartners',
  'getPartnerGroups',
  'getEnvelopeProfiles',
  'groupsOfPartners',
  'envelopeProfilesOfPartners',
  'listPartners',
  'listPartnerGroups',
  'upsertPartner',
  'deletePartner',
  'upsertPartnerGroup',
  'upsertEnvelopeProfile',
] as const;
const AREAS = [
  'identity',
  'partners',
  'channels',
  'routes',
  'rules',
  'grammars',
  'mappings',
  'mappingTests',
  'codeLists',
  'counters',
  'runs',
  'actions',
  'stats',
  'admin',
  'invitations',
  'identityProviders',
  'bundles',
  'uploads',
  'alerts',
  'webhooks',
  'archive',
] as const;

/** An inner source whose every listed member is a stub. */
const stub = <T>(keys: readonly string[]) =>
  Object.fromEntries(keys.map((k) => [k, async () => null])) as unknown as T;
const keysOf = (o: object) => Object.keys(o).sort();
const P = ['01940000-0000-7000-8000-00000000f001'];

describe('REQ-SEC-015 WP-806 deliverable 5 the scope wrappers classify every source member', () => {
  it('REQ-SEC-015 the pinned lists are exactly the members of each area interface', () => {
    expectTypeOf<keyof RunsSource>().toEqualTypeOf<(typeof RUNS)[number]>();
    expectTypeOf<keyof ActionsSource>().toEqualTypeOf<(typeof ACTIONS)[number]>();
    expectTypeOf<keyof StatsSource>().toEqualTypeOf<(typeof STATS)[number]>();
    expectTypeOf<keyof PartnersSource>().toEqualTypeOf<(typeof PARTNERS)[number]>();
    expectTypeOf<keyof Sources>().toEqualTypeOf<(typeof AREAS)[number]>();
  });

  it('REQ-SEC-015 each wrapper returns exactly the pinned members, built without the inner source', () => {
    // Extra members on the inner object must not leak through a wrapper.
    const extra = { payloadRead: async () => 'unscoped' };
    const runs = { ...stub<RunsSource>(RUNS), ...extra };
    const actions = { ...stub<ActionsSource>(ACTIONS), ...extra };
    const stats = { ...stub<StatsSource>(STATS), ...extra };
    const partners = { ...stub<PartnersSource>(PARTNERS), ...extra };
    const sources = { ...stub<Sources>(AREAS), runs, actions, stats, partners, extraArea: extra };
    const wrapped: [object, readonly string[]][] = [
      [scopeRunsSource(runs, P), RUNS],
      [scopeActionsSource(actions, runs, P), ACTIONS],
      [scopeStatsSource(stats, P), STATS],
      [scopePartnersSource(partners, P), PARTNERS],
      [scopeSources(sources, { partnerScope: P }), AREAS],
    ];
    for (const [wrapper, members] of wrapped) {
      expect(keysOf(wrapper)).toEqual([...members].sort());
      // A plain object: nothing inherited, so no inner member is reachable through a prototype.
      expect(Object.getPrototypeOf(wrapper)).toBe(Object.prototype);
      expect('payloadRead' in wrapper).toBe(false);
      expect('extraArea' in wrapper).toBe(false);
    }
  });
});

describe('REQ-SEC-015 WP-806 AC2 AC3 the stand-in of an out-of-scope id', () => {
  const KEY = new Uint8Array(32).fill(7);
  const Q = '01940000-0000-7000-8000-00000000abcd';
  const FULL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const flip = (id: string, at: number[]) =>
    [...id].map((c, i) => (at.includes(i) ? c.toUpperCase() : c)).join('');

  it('REQ-SEC-015 is a UUIDv8 with the RFC variant, never an artifact id, and keyed', () => {
    const ids = [Q, '0194ffff-abcd-7eef-bfab-cafebabedead', randomUUID(), randomUUID()];
    for (const id of ids) {
      const s = standInId(id, KEY);
      expect(s).toMatch(FULL_UUID);
      expect(s.toLowerCase()).not.toBe(id.toLowerCase());
      expect(standInId(id, KEY)).toBe(s);
      expect(standInId(id, randomBytes(32))).not.toBe(s);
    }
  });

  it('REQ-SEC-015 two spellings give equal stand-ins exactly when they are equal, as written and lower-cased', () => {
    const id = '0194ffff-abcd-7eef-bfab-cafebabedead';
    const spellings = [id, id.toUpperCase(), flip(id, [4]), flip(id, [9, 30]), flip(id, [19])];
    for (const a of spellings) {
      for (const b of spellings) {
        const [sa, sb] = [standInId(a, KEY), standInId(b, KEY)];
        expect(sa === sb).toBe(a === b);
        expect(sa.toLowerCase()).toBe(sb.toLowerCase());
      }
      // Upper case exactly where the id is upper case.
      const s = standInId(a, KEY);
      expect([...s].map((c) => c !== c.toLowerCase())).toEqual(
        [...a].map((c) => c !== c.toLowerCase()),
      );
    }
    expect(standInId(Q, KEY).toLowerCase()).not.toBe(standInId(id, KEY).toLowerCase());
  });

  it('REQ-SEC-015 a bulk action gets a fresh stand-in on every call, and in-scope ids unchanged', async () => {
    const inScope = { fromPartnerId: P[0] as string, toPartnerId: null };
    const outOfScope = { fromPartnerId: 'other', toPartnerId: null };
    const runs = {
      ...stub<RunsSource>(RUNS),
      getArtifacts: async (ids: readonly string[]) =>
        ids.map((id) => ({ id, ...(id === Q ? outOfScope : inScope) }) as never),
    };
    const seen: string[][] = [];
    const record = async (ids: readonly string[]) => {
      seen.push([...ids]);
      return { run: null, errors: [] };
    };
    const actions = {
      ...stub<ActionsSource>(ACTIONS),
      retryArtifacts: record,
      discardArtifacts: async (ids: readonly string[]) => {
        seen.push([...ids]);
        return { affected: 0, discardedIds: [], errors: [] };
      },
    };
    const scoped = scopeActionsSource(actions, runs, P);
    const IN = '01940000-0000-7000-8000-0000000000aa';
    await scoped.retryArtifacts([Q, IN, Q.toUpperCase()]);
    await scoped.retryArtifacts([Q]);
    await scoped.discardArtifacts([Q, Q.toUpperCase()], 'x');
    const [first, second, third] = seen as [string[], string[], string[]];
    expect(first[1]).toBe(IN);
    expect(first[0]).toMatch(FULL_UUID);
    // WP-807: the action gets the lower-case spelling the check read, so Q and q are one id.
    expect(first[2]).toBe(first[0]);
    expect(second[0]).not.toBe(first[0]);
    expect(third[0]).not.toBe(first[0]);
    expect(third[1]).toBe(third[0]);
    expect(seen.flat().filter((id) => id.toLowerCase() === Q)).toEqual([]);
  });
});

describe('REQ-SEC-015 WP-807 the runs wrapper, member by member (WP-806 follow-up)', () => {
  const IN = '01940000-0000-7000-8000-0000000000aa';
  const OUT = '01940000-0000-7000-8000-0000000000bb';
  const NONE = '01940000-0000-7000-8000-0000000000cc';
  const records = {
    [IN]: { id: IN, fromPartnerId: P[0], toPartnerId: null },
    [OUT]: { id: OUT, fromPartnerId: 'other', toPartnerId: null },
    [NONE]: { id: NONE, fromPartnerId: null, toPartnerId: null },
  } as Record<string, unknown>;
  const inner = (calls: string[]): RunsSource => ({
    ...stub<RunsSource>(RUNS),
    getArtifacts: async (ids) => ids.map((id) => (records[id] ?? null) as never),
    eventsOf: async (id) => {
      calls.push(`eventsOf ${id}`);
      return [{ at: 'x', level: 'info', code: null, message: id, data: null }];
    },
    tree: async (id) => {
      calls.push(`tree ${id}`);
      return { tree: id };
    },
    downloadUrl: async (id) => {
      calls.push(`downloadUrl ${id}`);
      return `https://blobs.test/${id}`;
    },
  });

  it.each([
    ['tree', (r: RunsSource, id: string) => r.tree(id), null],
    ['downloadUrl', (r: RunsSource, id: string) => r.downloadUrl(id, 300), null],
    ['eventsOf', (r: RunsSource, id: string) => r.eventsOf(id), []],
  ] as const)(
    'REQ-SEC-015 WP-807 %s reads only an in-scope artifact, never calling the inner source otherwise',
    async (name, read, hidden) => {
      const calls: string[] = [];
      const scoped = scopeRunsSource(inner(calls), P);
      expect(await read(scoped, IN)).not.toEqual(hidden);
      for (const id of [OUT, NONE, randomUUID()]) expect(await read(scoped, id)).toEqual(hidden);
      expect(calls).toEqual([`${name} ${IN}`]);
    },
  );

  it('REQ-SEC-015 WP-807 the run list is refused; runs by id and the trace cap pass through', async () => {
    const runs = { ...stub<RunsSource>(RUNS), traceNodeCap: 7, getRuns: async () => ['run'] };
    const scoped = scopeRunsSource(runs as never, P);
    await expect(scoped.listRuns({}, 10, null)).rejects.toMatchObject({
      message: SCOPED_FIELD_MESSAGE,
      extensions: { code: 'FORBIDDEN' },
    });
    expect(scoped.traceNodeCap).toBe(7);
    expect(await scoped.getRuns(['r'])).toEqual(['run']);
  });
});

describe('REQ-SEC-015 WP-807 the partners wrapper and the refused config areas', () => {
  const [p, q] = ['01940000-0000-7000-8000-00000000f001', '01940000-0000-7000-8000-00000000f002'];
  const partner = (id: string) => ({ id }) as never;
  const group = (id: string, memberIds: string[]) => ({ id, memberIds }) as never;
  const inner: PartnersSource = {
    ...stub<PartnersSource>(PARTNERS),
    getPartners: async (ids) => ids.map(partner),
    getPartnerGroups: async () => [group('g1', [p]), group('g2', [p, q]), group('g3', [])],
    getEnvelopeProfiles: async () =>
      [{ partnerId: p }, { partnerId: q }, { partnerId: null }] as never,
    groupsOfPartners: async (ids) => ids.map(() => [group('g1', [p]), group('g2', [p, q])]),
    envelopeProfilesOfPartners: async (ids) => ids.map((id) => [{ partnerId: id }] as never),
    listPartners: async (filter) => [filter as never],
  };
  const scoped = scopePartnersSource(inner, [p]);

  it('REQ-SEC-015 WP-807 AC2 every read keeps only the scope, and a group only when all its members are in it', async () => {
    expect(await scoped.getPartners([p, q.toUpperCase(), q])).toEqual([{ id: p }, null, null]);
    expect((await scoped.getPartnerGroups(['g1', 'g2', 'g3'])).map((g) => g?.id ?? null)).toEqual([
      'g1',
      null,
      null,
    ]);
    expect(await scoped.getEnvelopeProfiles(['a', 'b', 'c'])).toEqual([
      { partnerId: p },
      null,
      null,
    ]);
    expect((await scoped.groupsOfPartners([p, q])).map((l) => l.map((g) => g.id))).toEqual([
      ['g1'],
      [],
    ]);
    expect(await scoped.envelopeProfilesOfPartners([p, q])).toEqual([[{ partnerId: p }], []]);
    // Listing filters in the query: the scope, narrowed further by the caller's own ids.
    expect(await scoped.listPartners({ active: true }, { offset: 0, limit: 5 })).toEqual([
      { active: true, partnerIds: [p] },
    ]);
    expect(await scoped.listPartners({ partnerIds: [q] }, { offset: 0, limit: 5 })).toEqual([
      { partnerIds: [] },
    ]);
  });

  it('REQ-SEC-015 WP-807 AC2 group lists and partner writes are refused', async () => {
    for (const call of [
      () => scoped.listPartnerGroups(null, { offset: 0, limit: 5 }),
      () => scoped.upsertPartner({ code: 'X', name: 'X' }, async () => {}),
      () => scoped.deletePartner(p, async () => {}),
      () => scoped.upsertPartnerGroup({ code: 'G', name: 'G', memberIds: [] }, async () => {}),
      () => scoped.upsertEnvelopeProfile({ editype: 'x12', settings: {} }, async () => {}),
    ]) {
      await expect(call()).rejects.toMatchObject({ message: SCOPED_FIELD_MESSAGE });
    }
  });

  it('REQ-SEC-015 WP-807 AC2 every member of every other config, counter and admin area refuses', () => {
    const areas = refusedConfigAreas();
    expect(Object.keys(areas).sort()).toEqual(
      AREAS.filter(
        (a) =>
          ![
            'identity',
            'partners',
            'runs',
            'actions',
            'stats',
            'invitations',
            'identityProviders',
            'uploads',
          ].includes(a),
      ).sort(),
    );
    let members = 0;
    for (const area of Object.values(areas)) {
      for (const member of Object.values(area) as (() => unknown)[]) {
        expect(() => member()).toThrow(SCOPED_FIELD_MESSAGE);
        members += 1;
      }
    }
    expect(members).toBeGreaterThan(60);
  });

  it('REQ-SEC-015 WP-807 a scoped principal’s invitations are only its own preview and accept', async () => {
    const invitations = stub<Sources['invitations']>([
      'list',
      'create',
      'resend',
      'revoke',
      'preview',
      'accept',
    ]);
    const wrapped = scopeSources({ ...stub<Sources>(AREAS), invitations }, { partnerScope: [p] });
    expect(await wrapped.invitations.preview('t', 'e')).toBeNull();
    await expect(wrapped.invitations.list()).rejects.toMatchObject({
      message: SCOPED_FIELD_MESSAGE,
    });
  });
});

describe('WP-809 REQ-SEC-015 a scoped principal and identity providers', () => {
  it('WP-809 AC5 a scoped principal gets sign-in discovery only; every setting refuses', async () => {
    const keys = ['get', 'set', 'setEnabled', 'remove', 'claimDomain', 'verifyDomain'];
    const identityProviders = stub<Sources['identityProviders']>([...keys, 'signInOptions']);
    const wrapped = scopeSources(
      { ...stub<Sources>(AREAS), identityProviders },
      { partnerScope: P },
    );
    expect(await wrapped.identityProviders.signInOptions('acme.example')).toBeNull();
    for (const key of keys) {
      const member = wrapped.identityProviders[key as 'get'] as () => unknown;
      expect(() => member()).toThrow(SCOPED_FIELD_MESSAGE);
    }
  });
});

describe('REQ-SEC-015 WP-807 the actions wrapper passes on the id it checked', () => {
  it('REQ-SEC-015 WP-807 every action gets the checked id in lower case, never the caller’s spelling', async () => {
    const IN = '01940000-0000-7000-8000-0000000000aa';
    const lookups: string[][] = [];
    const runs = {
      ...stub<RunsSource>(RUNS),
      getArtifacts: async (ids: readonly string[]) => {
        lookups.push([...ids]);
        return ids.map((id) => ({ id, fromPartnerId: P[0] as string, toPartnerId: null }) as never);
      },
    };
    const seen: string[][] = [];
    const record = async (ids: readonly string[]) => {
      seen.push([...ids]);
      return { run: null, errors: [] };
    };
    const actions = {
      ...stub<ActionsSource>(ACTIONS),
      retryArtifacts: record,
      reprocessArtifacts: record,
      resendArtifacts: record,
      discardArtifacts: async (ids: readonly string[]) => {
        seen.push([...ids]);
        return { affected: 0, discardedIds: [], errors: [] };
      },
    };
    const scoped = scopeActionsSource(actions, runs, P);
    const mixed = [IN.toUpperCase(), 'not-a-uuid'];
    await scoped.retryArtifacts(mixed);
    await scoped.reprocessArtifacts(mixed);
    await scoped.resendArtifacts(mixed, null);
    await scoped.discardArtifacts(mixed, 'x');
    // The check read the lower-case id, and each action got exactly that id.
    expect(lookups).toEqual([[IN], [IN], [IN], [IN]]);
    expect(seen).toEqual([0, 1, 2, 3].map(() => [IN, 'not-a-uuid']));
  });
});
