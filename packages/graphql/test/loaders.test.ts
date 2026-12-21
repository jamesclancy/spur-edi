import { describe, expect, it, vi } from 'vitest';
import { createMockWorld } from '../src/mocks/fixtures.ts';
import type { PartnerGroupRec, PartnerRec } from '../src/records.ts';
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

describe('AC7 REQ-API-007 DataLoader batching', () => {
  it('REQ-API-007 partners -> groups -> members calls each batch method once per nesting level', async () => {
    const { ctx, spies, partners } = spiedContext();
    const result = await run(
      '{ partners(first: 50) { edges { node { id groups { id members { id } } } } } }',
      {},
      ctx,
    );
    expect(result.errors).toBeUndefined();
    const edges = result.data.partners.edges;
    expect(edges).toHaveLength(10);
    expect(edges[0].node.groups[0].members.map((m: { id: string }) => m.id)).toEqual([
      pid(0),
      pid(3),
      pid(6),
      pid(9),
    ]);
    // Level 1: one call for the groups of all ten partners.
    expect(spies.groupsOfPartners).toHaveBeenCalledTimes(1);
    expect(spies.groupsOfPartners.mock.calls[0]?.[0]).toEqual(partners.map((p) => p.id));
    // Level 2: one call for the members of every group, each id once.
    expect(spies.getPartners).toHaveBeenCalledTimes(1);
    expect(new Set(spies.getPartners.mock.calls[0]?.[0]).size).toBe(10);
  });

  it('REQ-API-007 loaders are per request: a new context starts with empty caches', async () => {
    const first = spiedContext();
    await run('{ partners { edges { node { groups { id } } } } }', {}, first.ctx);
    const second = spiedContext();
    await run('{ partners { edges { node { groups { id } } } } }', {}, second.ctx);
    expect(second.spies.groupsOfPartners).toHaveBeenCalledTimes(1);
  });

  it('REQ-API-007 id relations (route outbound partner, group, profile, channel) go through loaders', async () => {
    const ctx = createStubContext(createMockWorld());
    const getChannels = vi.spyOn(ctx.sources.channels, 'getChannels');
    const getPartners = vi.spyOn(ctx.sources.partners, 'getPartners');
    const result = await run(
      `{ routes { inbound { channel { id } } outbound {
          channel { id } toPartner { id } toGroup { id } envelopeProfile { id } } } }`,
      {},
      ctx,
    );
    expect(result.errors).toBeUndefined();
    expect(getChannels).toHaveBeenCalledTimes(1);
    expect(getPartners.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('REQ-API-007 rule mapping and pinned version, and artifact run, go through loaders', async () => {
    const ctx = createStubContext(createMockWorld());
    const getMappings = vi.spyOn(ctx.sources.mappings, 'getMappings');
    const getRuns = vi.spyOn(ctx.sources.runs, 'getRuns');
    const rules = await run(
      '{ translationRules { mapping { id } pinnedVersion { id } } }',
      {},
      ctx,
    );
    expect(rules.errors).toBeUndefined();
    expect(getMappings).toHaveBeenCalledTimes(1);
    const artifacts = await run(
      '{ artifacts(filter: { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" }, first: 5) { edges { node { run { id } } } } }',
      {},
      ctx,
    );
    expect(artifacts.errors).toBeUndefined();
    expect(getRuns).toHaveBeenCalledTimes(1);
  });
});
