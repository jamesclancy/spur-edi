import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  scopeActionsSource,
  scopeRunsSource,
  scopeSources,
  scopeStatsSource,
  standInId,
} from '../src/scope.ts';
import type { ActionsSource, RunsSource, Sources, StatsSource } from '../src/sources/index.ts';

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
  'bundles',
  'uploads',
  'alerts',
  'webhooks',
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
    expectTypeOf<keyof Sources>().toEqualTypeOf<(typeof AREAS)[number]>();
  });

  it('REQ-SEC-015 each wrapper returns exactly the pinned members, built without the inner source', () => {
    // Extra members on the inner object must not leak through a wrapper.
    const extra = { payloadRead: async () => 'unscoped' };
    const runs = { ...stub<RunsSource>(RUNS), ...extra };
    const actions = { ...stub<ActionsSource>(ACTIONS), ...extra };
    const stats = { ...stub<StatsSource>(STATS), ...extra };
    const sources = { ...stub<Sources>(AREAS), runs, actions, stats, extraArea: extra };
    const wrapped: [object, readonly string[]][] = [
      [scopeRunsSource(runs, P), RUNS],
      [scopeActionsSource(actions, runs, P), ACTIONS],
      [scopeStatsSource(stats, P), STATS],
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
    expect(first[2]).not.toBe(first[0]);
    expect(first[2]?.toLowerCase()).toBe(first[0]);
    expect(second[0]).not.toBe(first[0]);
    expect(third[0]).not.toBe(first[0]);
    expect(third[1]).not.toBe(third[0]);
    expect(third[1]?.toLowerCase()).toBe(third[0]);
    expect(seen.flat().filter((id) => id.toLowerCase() === Q)).toEqual([]);
  });
});
