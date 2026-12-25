import type { Role } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-533 (R-07): reading a document's tree is audited like a payload download.

const acme = I.tenant[0];
const DOCUMENT = I.artifact[1];
const FILE = I.artifact[0];
const TREE = 'query ($id: ID!) { artifact(id: $id) { id tree } }';
const TREE_TWICE =
  'query ($id: ID!) { a: artifact(id: $id) { tree } b: artifact(id: $id) { again: tree } }';

const as = (role: Role, world: World) =>
  createStubContext(world, fixedClock(), { ...STUB_PRINCIPAL, role });
const views = (world: World) =>
  world.data[acme]?.auditEvents.filter((e) => e.action === 'artifact.view') ?? [];

describe('WP-533 AC5 tree reads are audited', () => {
  it('R-07 REQ-SEC-008 REQ-API-008 an operator reading a document tree writes one artifact.view entry', async () => {
    const world = createMockWorld();
    const result = await run(TREE, { id: DOCUMENT }, as('operator', world));
    expect(result.errors).toBeUndefined();
    expect(result.data?.artifact.tree).toEqual({ segments: [] });
    const entries = views(world);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      entityType: 'artifact',
      entityId: DOCUMENT,
      before: null,
      after: { kind: 'document' },
    });
    // REQ-SEC-009: no payload content in the entry.
    expect(JSON.stringify(entries[0])).not.toContain('segments');
  });

  it('R-07 reading the same tree twice in one request writes one entry', async () => {
    const world = createMockWorld();
    const result = await run(TREE_TWICE, { id: DOCUMENT }, as('operator', world));
    expect(result.errors).toBeUndefined();
    expect(result.data?.a.tree).toEqual({ segments: [] });
    expect(result.data?.b.again).toEqual({ segments: [] });
    expect(views(world)).toHaveLength(1);
  });

  it('R-07 each request writes its own entry', async () => {
    const world = createMockWorld();
    await run(TREE, { id: DOCUMENT }, as('operator', world));
    await run(TREE, { id: DOCUMENT }, as('operator', world));
    expect(views(world)).toHaveLength(2);
  });

  it('R-07 a file returns a null tree and writes nothing', async () => {
    const world = createMockWorld();
    const result = await run(TREE, { id: FILE }, as('operator', world));
    expect(result.errors).toBeUndefined();
    expect(result.data?.artifact.tree).toBeNull();
    expect(views(world)).toHaveLength(0);
  });

  it('R-07 role matrix a viewer is still FORBIDDEN and writes nothing', async () => {
    const world = createMockWorld();
    const result = await run(TREE, { id: DOCUMENT }, as('viewer', world));
    expect(result.errors?.map((e) => e.extensions?.code)).toEqual(['FORBIDDEN']);
    expect(views(world)).toHaveLength(0);
  });
});
