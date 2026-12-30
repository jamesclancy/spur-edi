import { CriticalityLevel, diff } from '@graphql-inspector/core';
import { buildSchema, type DocumentNode, Kind, parse, print } from 'graphql';
import { describe, expect, it } from 'vitest';
import { createMockWorld, FIXTURE_IDS } from '../src/mocks/fixtures.ts';
import type { PartnerGroupRec } from '../src/records.ts';
import { createStubContext } from '../src/stub-context.ts';
import { repoFile, run } from './helpers.ts';

const CR_024_TYPES = ['PartnerGroupConnection', 'PartnerGroupEdge', 'PartnerGroupFilter'];

/** The committed SDL without the CR-024 additions: the schema as it was before WP-530. */
function withoutCr024(sdl: string): string {
  const doc = parse(sdl);
  const definitions = doc.definitions.flatMap((d) => {
    if (!('name' in d) || !d.name) return [d];
    if (CR_024_TYPES.includes(d.name.value)) return [];
    if (d.kind === Kind.OBJECT_TYPE_DEFINITION && d.name.value === 'Query') {
      return [{ ...d, fields: d.fields?.filter((f) => f.name.value !== 'partnerGroups') }];
    }
    return [d];
  });
  return print({ ...doc, definitions } as DocumentNode);
}

const gid = (n: number) => `b2000000-0000-4000-8000-${String(1000 + n).padStart(12, '0')}`;

/** A stub context whose first tenant has `count` groups, created in reverse code order. */
function withGroups(count: number) {
  const ctx = createStubContext(createMockWorld());
  ctx.data.partnerGroups = Array.from({ length: count }, (_, i) => ({
    id: gid(i),
    code: `G${String(count - 1 - i).padStart(3, '0')}`,
    name: `Group ${count - 1 - i}`,
    memberIds: [],
  }));
  return ctx;
}

const GROUPS = `query ($filter: PartnerGroupFilter, $first: Int, $after: String) {
  partnerGroups(filter: $filter, first: $first, after: $after) {
    edges { cursor node { id code name members { code } } }
    pageInfo { hasNextPage hasPreviousPage endCursor }
  }
}`;

type Edge = { cursor: string; node: { id: string; code: string; members: { code: string }[] } };
const codes = (edges: Edge[]) => edges.map((e) => e.node.code);

describe('WP-530 Query.partnerGroups schema (CR-024, REQ-API-001)', () => {
  it('AC1 REQ-API-001 CR-024 graphql-inspector reports only the non-breaking CR-024 additions', async () => {
    const after = repoFile('apps/api/schema.graphql');
    const changes = await diff(buildSchema(withoutCr024(after)), buildSchema(after));
    expect(changes.filter((c) => c.criticality.level !== CriticalityLevel.NonBreaking)).toEqual([]);
    // Each added type or field also reports its own fields and arguments; group them by root.
    const roots = new Set(
      changes.map((c) =>
        c.path?.startsWith('Query.') ? 'Query.partnerGroups' : c.path?.split('.')[0],
      ),
    );
    expect([...roots].sort()).toEqual([...CR_024_TYPES, 'Query.partnerGroups'].sort());
    expect(
      changes.every((c) =>
        c.path?.startsWith('Query.') ? c.path.startsWith('Query.partnerGroups') : true,
      ),
    ).toBe(true);
  });

  it('AC1 CR-024 the filter search argument carries the CR-024 description', () => {
    const sdl = repoFile('apps/api/schema.graphql');
    expect(sdl).toContain(
      'input PartnerGroupFilter {\n  """Matches code or name, as PartnerFilter.search does."""\n  search: String\n}',
    );
    expect(sdl).toContain(
      'partnerGroups(filter: PartnerGroupFilter, includeArchived: Boolean = false, first: Int, after: String): PartnerGroupConnection!',
    );
  });
});

describe('WP-530 Query.partnerGroups against the mock sources (CR-024)', () => {
  it('AC2 CR-024 partnerGroups lists every group ordered by code, including a group with no members', async () => {
    const result = await run<{ partnerGroups: { edges: Edge[] } }>(GROUPS);
    expect(result.errors).toBeUndefined();
    const edges = result.data?.partnerGroups.edges ?? [];
    expect(codes(edges)).toEqual(['PROSPECTS', 'RETAIL']);
    expect(edges.map((e) => e.node.id)).toEqual([
      FIXTURE_IDS.partnerGroup[1],
      FIXTURE_IDS.partnerGroup[0],
    ]);
    expect(edges[0]?.node.members).toEqual([]);
    expect(edges[1]?.node.members.map((m) => m.code)).toEqual(['GLOBEX', 'INITECH']);
  });

  it('AC2 CR-024 partnerGroups orders by code whatever the stored order', async () => {
    const result = await run<{ partnerGroups: { edges: Edge[] } }>(GROUPS, {}, withGroups(5));
    expect(codes(result.data?.partnerGroups.edges ?? [])).toEqual([
      'G000',
      'G001',
      'G002',
      'G003',
      'G004',
    ]);
  });

  it.each([
    ['code', 'retail', ['RETAIL']],
    ['name', 'buyers', ['RETAIL']],
    ['name, case-insensitively', 'PROSP', ['PROSPECTS']],
    ['nothing', 'zzz', []],
  ])('AC2 CR-024 search filters by %s', async (_, search, expected) => {
    const result = await run<{ partnerGroups: { edges: Edge[] } }>(GROUPS, { filter: { search } });
    expect(result.errors).toBeUndefined();
    expect(codes(result.data?.partnerGroups.edges ?? [])).toEqual(expected);
  });

  it("AC2 REQ-SEC-001 CR-024 tenant B's groups never appear for tenant A", async () => {
    const world = createMockWorld();
    const tenantB = FIXTURE_IDS.tenant[1] as string;
    const other: PartnerGroupRec = {
      id: gid(999),
      code: 'AAA-OTHER-TENANT',
      name: 'Retail of tenant B',
      memberIds: [],
    };
    world.data[tenantB]?.partnerGroups.push(other);
    const ctx = createStubContext(world);
    const all = await run<{ partnerGroups: { edges: Edge[] } }>(GROUPS, {}, ctx);
    expect(codes(all.data?.partnerGroups.edges ?? [])).toEqual(['PROSPECTS', 'RETAIL']);
    const searched = await run<{ partnerGroups: { edges: Edge[] } }>(
      GROUPS,
      { filter: { search: 'retail' } },
      ctx,
    );
    expect(codes(searched.data?.partnerGroups.edges ?? [])).toEqual(['RETAIL']);
  });

  it('AC2 CR-024 a group saved with no members is listed by partnerGroups', async () => {
    const ctx = createStubContext();
    const saved = await run(
      `mutation { upsertPartnerGroup(input: { code: "EMPTY", name: "Empty", memberIds: [] }) {
        partnerGroup { id } errors { code } } }`,
      {},
      ctx,
    );
    expect(saved.data?.upsertPartnerGroup.errors).toEqual([]);
    const result = await run<{ partnerGroups: { edges: Edge[] } }>(GROUPS, {}, ctx);
    expect(codes(result.data?.partnerGroups.edges ?? [])).toEqual(['EMPTY', 'PROSPECTS', 'RETAIL']);
  });
});

describe('WP-530 partnerGroups paging (REQ-API-002)', () => {
  it('AC3 REQ-API-002 partnerGroups pages with a default of 50', async () => {
    const result = await run<{
      partnerGroups: { edges: Edge[]; pageInfo: { hasNextPage: boolean } };
    }>(GROUPS, {}, withGroups(120));
    expect(result.data?.partnerGroups.edges).toHaveLength(50);
    expect(result.data?.partnerGroups.pageInfo.hasNextPage).toBe(true);
  });

  it('AC3 REQ-API-002 first: 201 is clamped to 200, as partners clamps it', async () => {
    const ctx = withGroups(250);
    const groups = await run<{ partnerGroups: { edges: Edge[] } }>(GROUPS, { first: 201 }, ctx);
    expect(groups.errors).toBeUndefined();
    expect(groups.data?.partnerGroups.edges).toHaveLength(200);
    ctx.data.partners = Array.from({ length: 250 }, (_, i) => ({
      id: `b1000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`,
      code: `P${i}`,
      name: `Partner ${i}`,
      isSelf: false,
      active: true,
      ackSlaMinutes: null,
      attributes: {},
      identifiers: [],
    }));
    const partners = await run(`{ partners(first: 201) { edges { node { id } } } }`, {}, ctx);
    expect(partners.data?.partners.edges).toHaveLength(200);
  });

  it('AC3 REQ-API-002 a negative first is rejected as partners rejects it', async () => {
    const result = await run(GROUPS, { first: -1 }, withGroups(3));
    expect(result.errors?.[0]?.message).toMatch(/>=0/);
  });

  it('AC3 REQ-API-002 opaque cursors walk every group once, in code order', async () => {
    const ctx = withGroups(7);
    const seen: string[] = [];
    let after: string | null = null;
    type Page = {
      partnerGroups: { edges: Edge[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
    };
    for (;;) {
      const r: Awaited<ReturnType<typeof run<Page>>> = await run<Page>(
        GROUPS,
        { first: 3, after },
        ctx,
      );
      const conn: Page['partnerGroups'] | undefined = r.data?.partnerGroups;
      if (!conn) throw new Error(JSON.stringify(r.errors));
      for (const e of conn.edges) {
        expect(e.cursor).toMatch(/^[A-Za-z0-9+/=]+$/);
        expect(e.cursor).not.toMatch(/G0|Group/);
      }
      seen.push(...codes(conn.edges));
      if (!conn.pageInfo.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    expect(seen).toEqual(['G000', 'G001', 'G002', 'G003', 'G004', 'G005', 'G006']);
  });

  it('AC3 REQ-API-002 an unknown cursor is handled as partners handles it', async () => {
    const ctx = withGroups(3);
    const groups = await run(GROUPS, { after: 'nonsense' }, ctx);
    const partners = await run(
      `query ($after: String) { partners(after: $after) { edges { node { id } } } }`,
      { after: 'nonsense' },
      ctx,
    );
    expect(groups.errors?.map((e) => e.extensions?.code)).toEqual(
      partners.errors?.map((e) => e.extensions?.code),
    );
    expect(groups.data?.partnerGroups.edges.length ?? null).toBe(
      partners.data?.partners.edges.length ?? null,
    );
  });
});

describe('WP-530 partnerGroups auth scope (CR-024, section 15)', () => {
  it('CR-024 any tenant member, a viewer included, may list partner groups', async () => {
    const world = createMockWorld();
    const ctx = createStubContext(world, undefined, {
      ...createStubContext(world).principal,
      role: 'viewer',
    });
    const result = await run<{ partnerGroups: { edges: Edge[] } }>(GROUPS, {}, ctx);
    expect(result.errors).toBeUndefined();
    expect(codes(result.data?.partnerGroups.edges ?? [])).toEqual(['PROSPECTS', 'RETAIL']);
  });
});
