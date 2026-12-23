import {
  type OperationDefinitionNode,
  parse,
  TypeInfo,
  ValidationContext,
  validate,
} from 'graphql';
import { describe, expect, it, vi } from 'vitest';
import { createLimitsRule, DEFAULT_MAX_COST, measureOperation } from '../src/limits.ts';
import { createMockWorld } from '../src/mocks/fixtures.ts';
import type { PartnerGroupRec, PartnerRec } from '../src/records.ts';
import { schema } from '../src/schema/index.ts';
import { createStubContext } from '../src/stub-context.ts';
import { run } from './helpers.ts';

const pid = (i: number) => `b1000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`;
const gid = (i: number) => `b2000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`;

/** Ten partners in three groups, with spies on the partners area's batch methods. */
function spiedContext() {
  const ctx = createStubContext(createMockWorld());
  const partners: PartnerRec[] = Array.from({ length: 10 }, (_, i) => ({
    id: pid(i),
    code: `P${i}`,
    name: `Partner ${i}`,
    isSelf: false,
    active: true,
    ackSlaMinutes: null,
    attributes: {},
    identifiers: [],
  }));
  const groups: PartnerGroupRec[] = [0, 1, 2].map((g) => ({
    id: gid(g),
    code: `G${g}`,
    name: `Group ${g}`,
    memberIds: partners.filter((_, i) => i % 3 === g).map((p) => p.id),
  }));
  ctx.data.partners = partners;
  ctx.data.partnerGroups = groups;
  const source = ctx.sources.partners;
  const spies = {
    groupsOfPartners: vi.spyOn(source, 'groupsOfPartners'),
    getPartners: vi.spyOn(source, 'getPartners'),
    getPartnerGroups: vi.spyOn(source, 'getPartnerGroups'),
  };
  return { ctx, spies, partners, groups };
}

/** The AC7 query, as WP-517 states it. */
export const AC7_QUERY = '{ partners(first: 50) { edges { node { groups { members { id } } } } } }';

describe('AC7 REQ-API-007 DataLoader batching', () => {
  it('AC7 REQ-API-007 partners -> groups -> members calls each batch method once per nesting level', async () => {
    const { ctx, spies, partners } = spiedContext();
    const result = await run(AC7_QUERY, {}, ctx);
    expect(result.errors).toBeUndefined();
    const edges = result.data.partners.edges;
    expect(edges).toHaveLength(10);
    expect(edges[0].node.groups[0].members.map((m: { id: string }) => m.id)).toEqual([
      pid(0),
      pid(3),
      pid(6),
      pid(9),
    ]);
    // Members come by id from the group records, so no group is fetched by id.
    expect(spies.getPartnerGroups).not.toHaveBeenCalled();
    // Level 1: one call for the groups of all ten partners.
    expect(spies.groupsOfPartners).toHaveBeenCalledTimes(1);
    expect(spies.groupsOfPartners.mock.calls[0]?.[0]).toEqual(partners.map((p) => p.id));
    // Level 2: one call for the members of every group, each id once.
    expect(spies.getPartners).toHaveBeenCalledTimes(1);
    expect(new Set(spies.getPartners.mock.calls[0]?.[0]).size).toBe(10);
  });

  it('AC7 REQ-API-007 Q-193 the AC7 query costs about 5,600, within the default limit', () => {
    const document = parse(AC7_QUERY);
    const context = new ValidationContext(schema, document, new TypeInfo(schema), () => {});
    const operation = document.definitions[0] as OperationDefinitionNode;
    // members 1 + 10 * 1; groups 1 + 10 * 11; partners 1 + 50 * (edges 1 + node 1 + groups 111)
    expect(measureOperation(context, operation).cost).toBe(1 + 50 * 113);
    expect(1 + 50 * 113).toBeLessThanOrEqual(DEFAULT_MAX_COST);
    expect(validate(schema, document, [createLimitsRule()])).toEqual([]);
  });

  it('REQ-API-007 loaders are per request: a new context starts with empty caches', async () => {
    const first = spiedContext();
    await run('{ partners { edges { node { groups { id } } } } }', {}, first.ctx);
    await run('{ partners { edges { node { groups { id } } } } }', {}, first.ctx);
    // The same request's loader serves the second read from its cache.
    expect(first.spies.groupsOfPartners).toHaveBeenCalledTimes(1);
    const second = spiedContext();
    expect(second.ctx.loaders).not.toBe(first.ctx.loaders);
    await run('{ partners { edges { node { groups { id } } } } }', {}, second.ctx);
    expect(second.spies.groupsOfPartners).toHaveBeenCalledTimes(1);
  });

  it('REQ-API-007 mock sources are bound to the request tenant', async () => {
    const world = createMockWorld();
    const [own, other] = Object.keys(world.data);
    const ctx = createStubContext(world);
    const foreign = world.data[other as string]?.partners[0]?.id as string;
    expect(own).toBe(ctx.principal.tenantId);
    expect(await ctx.sources.partners.getPartners([foreign])).toEqual([null]);
  });

  it('REQ-API-007 id relations (route outbound partner, group, profile, channel) go through loaders', async () => {
    const ctx = createStubContext(createMockWorld());
    const getChannels = vi.spyOn(ctx.sources.channels, 'getChannels');
    const getPartners = vi.spyOn(ctx.sources.partners, 'getPartners');
    const getGroups = vi.spyOn(ctx.sources.partners, 'getPartnerGroups');
    const getProfiles = vi.spyOn(ctx.sources.partners, 'getEnvelopeProfiles');
    const result = await run(
      `{ routes { inbound { channel { id } } outbound {
          channel { id } toPartner { id } toGroup { id } envelopeProfile { id } } } }`,
      {},
      ctx,
    );
    expect(result.errors).toBeUndefined();
    expect(getChannels).toHaveBeenCalledTimes(1);
    expect(getPartners.mock.calls.length).toBeLessThanOrEqual(1);
    expect(getGroups.mock.calls.length).toBeLessThanOrEqual(1);
    expect(getProfiles.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('REQ-API-007 rule mapping and pinned version, and artifact run, route and version, go through loaders', async () => {
    const ctx = createStubContext(createMockWorld());
    const getMappings = vi.spyOn(ctx.sources.mappings, 'getMappings');
    const getVersions = vi.spyOn(ctx.sources.mappings, 'getMappingVersions');
    const getRuns = vi.spyOn(ctx.sources.runs, 'getRuns');
    const getRoutes = vi.spyOn(ctx.sources.routes, 'getRoutes');
    const rules = await run(
      '{ translationRules { mapping { id } pinnedVersion { id } } }',
      {},
      ctx,
    );
    expect(rules.errors).toBeUndefined();
    expect(getMappings).toHaveBeenCalledTimes(1);
    const artifacts = await run(
      '{ artifacts(filter: { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" }, first: 5) { edges { node { run { id route { id } } mappingVersion { id } } } } }',
      {},
      ctx,
    );
    expect(artifacts.errors).toBeUndefined();
    expect(getRuns).toHaveBeenCalledTimes(1);
    expect(getRoutes.mock.calls.length).toBeLessThanOrEqual(1);
    // One call for the rules' pinned versions, at most one more for the artifacts' versions.
    expect(getVersions.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('WP-503 REQ-API-007 code list entries', () => {
  it('REQ-API-007 codeLists { entries } reads the entries of every list in one batch per search', async () => {
    const ctx = createStubContext(createMockWorld());
    const lists = Array.from({ length: 5 }, (_, i) => ({
      id: `b3000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`,
      code: `L${i}`,
      name: `List ${i}`,
      columns: ['v'],
      updatedAt: '2026-12-23T00:00:00.000Z',
      entries: [
        { key: `A${i}`, values: { v: 'x' } },
        { key: `B${i}`, values: { v: 'y' } },
      ],
    }));
    ctx.data.codeLists = lists;
    const spy = vi.spyOn(ctx.sources.codeLists, 'entriesOfLists');
    const result = await run(
      '{ codeLists { code all: entries { edges { node { key } } } y: entries(search: "y") { edges { node { key } } } } }',
      {},
      ctx,
    );
    expect(result.errors).toBeUndefined();
    expect(result.data.codeLists).toHaveLength(5);
    expect(result.data.codeLists[2]).toEqual({
      code: 'L2',
      all: { edges: [{ node: { key: 'A2' } }, { node: { key: 'B2' } }] },
      y: { edges: [{ node: { key: 'B2' } }] },
    });
    // One call for the unfiltered entries of all five lists, one for the search.
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls.map((c) => [c[0].length, c[1]])).toEqual([
      [5, null],
      [5, 'y'],
    ]);
  });
});
