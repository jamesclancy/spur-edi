import { describe, expect, it, vi } from 'vitest';
import { createMockWorld, FIXTURE_IDS } from '../src/mocks/fixtures.ts';
import type { MappingRec, MockArtifactRec } from '../src/records.ts';
import { createStubContext } from '../src/stub-context.ts';
import { run } from './helpers.ts';

const mid = (i: number) => `f1000000-0000-4000-8000-${String(100 + i).padStart(12, '0')}`;
const vid = (m: number, v: number) =>
  `f2000000-0000-4000-8000-${String(100 + m * 10 + v).padStart(12, '0')}`;
const aid = (i: number) => `f7000000-0000-4000-8000-${String(100 + i).padStart(12, '0')}`;

const WINDOW = 'filter: { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" }';

/** Three mappings with two versions each, and 20 artifacts spread over their versions. */
function spiedContext() {
  const world = createMockWorld();
  const ctx = createStubContext(world);
  const template = ctx.data.artifacts[0] as MockArtifactRec;
  const mappings: MappingRec[] = [0, 1, 2].map((m) => ({
    id: mid(m),
    code: `M${m}`,
    name: `Mapping ${m}`,
    fromEditype: 'edifact',
    fromMessageType: 'ORDERS',
    toEditype: 'x12',
    toMessageType: '850',
    currentVersionId: vid(m, 1),
    draftVersionId: null,
    versions: [1, 2].map((v) => ({
      id: vid(m, v),
      mappingId: mid(m),
      version: v,
      status: 'published' as const,
      source: 'export default () => {};',
      sdkVersion: '0.0.0',
      sourceHash: 'e'.repeat(64),
      notes: null,
      createdById: null,
      createdAt: template.createdAt,
    })),
    testCases: [],
  }));
  ctx.data.mappings = mappings;
  ctx.data.artifacts = Array.from({ length: 20 }, (_, i) => ({
    ...template,
    id: aid(i),
    parentIds: [],
    mappingVersionId: vid(i % 3, (i % 2) + 1),
  }));
  const spies = {
    getMappings: vi.spyOn(ctx.sources.mappings, 'getMappings'),
    getMappingVersions: vi.spyOn(ctx.sources.mappings, 'getMappingVersions'),
  };
  return { ctx, spies };
}

describe('WP-519 MappingVersion.mapping (CR-020)', () => {
  it('AC2 REQ-API-007 CR-020 MappingVersion.mapping batches through the mapping loader', async () => {
    const { ctx, spies } = spiedContext();
    const result = await run(
      `{ artifacts(${WINDOW}, first: 50) { edges { node { id mappingVersion { id mapping { id } } } } } }`,
      {},
      ctx,
    );
    expect(result.errors).toBeUndefined();
    const edges = result.data.artifacts.edges as {
      node: { id: string; mappingVersion: { id: string; mapping: { id: string } } };
    }[];
    expect(edges).toHaveLength(20);
    for (const { node } of edges) {
      const i = Number(node.id.slice(-3)) - 100;
      expect(node.mappingVersion.mapping.id).toBe(mid(i % 3));
    }
    expect(spies.getMappingVersions).toHaveBeenCalledTimes(1);
    expect(spies.getMappings).toHaveBeenCalledTimes(1);
    expect([...(spies.getMappings.mock.calls[0]?.[0] ?? [])].sort()).toEqual(
      [mid(0), mid(1), mid(2)].sort(),
    );
  });

  it('AC3 CR-020 the mock world answers an artifact mapping version with its mapping id and name', async () => {
    const result = await run(
      `{
        artifacts(${WINDOW}, first: 200) {
          edges { node { mappingVersion { id version mapping { id name versions { id } } } } }
        }
      }`,
      {},
      createStubContext(createMockWorld()),
    );
    expect(result.errors).toBeUndefined();
    const versions = (
      result.data.artifacts.edges as {
        node: {
          mappingVersion: {
            id: string;
            version: number;
            mapping: { id: string; name: string; versions: { id: string }[] };
          } | null;
        };
      }[]
    )
      .map((e) => e.node.mappingVersion)
      .filter((v) => v !== null);
    expect(versions.length).toBeGreaterThan(0);
    for (const v of versions) {
      expect(v.mapping).toMatchObject({ id: FIXTURE_IDS.mapping[0], name: 'ORDERS to 850' });
      expect(v.mapping.versions.map((x) => x.id)).toContain(v.id);
    }
  });

  it('AC3 CR-020 every mock mapping version carries the id of the mapping that holds it', () => {
    const world = createMockWorld();
    for (const data of Object.values(world.data)) {
      for (const m of data.mappings) {
        for (const v of m.versions) expect(v.mappingId).toBe(m.id);
      }
    }
  });

  it('CR-020 a saved draft version leads back to its mapping', async () => {
    const ctx = createStubContext(createMockWorld());
    const result = await run(
      `mutation { saveMappingDraft(input: { code: "NEW", name: "New mapping", fromEditype: X12,
          fromMessageType: "850", toEditype: EDIFACT, toMessageType: "ORDERS", source: "x" }) {
          mapping { id draft { mapping { id } } } errors { code } } }`,
      {},
      ctx,
    );
    expect(result.errors).toBeUndefined();
    const mapping = result.data.saveMappingDraft.mapping;
    expect(mapping.draft.mapping.id).toBe(mapping.id);
  });
});
