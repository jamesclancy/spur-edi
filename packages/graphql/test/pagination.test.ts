import { getNamedType, isObjectType } from 'graphql';
import { describe, expect, it } from 'vitest';
import { createMockWorld, FIXTURE_IDS } from '../src/mocks/fixtures.ts';
import { schema } from '../src/schema/index.ts';
import { createStubContext } from '../src/stub-context.ts';
import { run } from './helpers.ts';

/** A stub context whose first tenant has `count` partners. */
function withPartners(count: number) {
  const world = createMockWorld();
  const ctx = createStubContext(world);
  ctx.data.partners = Array.from({ length: count }, (_, i) => ({
    id: `b1000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`,
    code: `P${i}`,
    name: `Partner ${i}`,
    isSelf: false,
    active: true,
    ackSlaMinutes: null,
    attributes: {},
    identifiers: [],
  }));
  return ctx;
}

const PARTNERS = `query ($first: Int, $after: String) {
  partners(first: $first, after: $after) {
    edges { cursor node { code } }
    pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
  }
}`;

describe('connections (REQ-API-002)', () => {
  it('REQ-API-002 every connection field accepts first and after only', () => {
    const fields = [schema.getQueryType(), ...Object.values(schema.getTypeMap())]
      .filter(isObjectType)
      .flatMap((t) => Object.values(t.getFields()))
      .filter((f) => getNamedType(f.type).name.endsWith('Connection'));
    expect(fields.map((f) => f.name).sort()).toEqual(
      expect.arrayContaining([
        'artifacts',
        'auditEvents',
        'entries',
        'members',
        'partners',
        'runs',
      ]),
    );
    for (const field of fields) {
      const paging = field.args.filter((a) =>
        ['first', 'after', 'last', 'before'].includes(a.name),
      );
      expect(paging.map((a) => `${a.name}: ${a.type}`)).toEqual(['first: Int', 'after: String']);
    }
  });

  it('REQ-API-002 first defaults to 50', async () => {
    const result = await run(PARTNERS, {}, withPartners(120));
    expect(result.errors).toBeUndefined();
    expect(result.data.partners.edges).toHaveLength(50);
    expect(result.data.partners.pageInfo.hasNextPage).toBe(true);
  });

  it('REQ-API-002 first above 200 is clamped to 200', async () => {
    const result = await run(PARTNERS, { first: 500 }, withPartners(250));
    expect(result.errors).toBeUndefined();
    expect(result.data.partners.edges).toHaveLength(200);
  });

  it('REQ-API-002 after continues from an opaque base64 cursor', async () => {
    const ctx = withPartners(5);
    const first = await run(PARTNERS, { first: 2 }, ctx);
    const cursor: string = first.data.partners.pageInfo.endCursor;
    expect(cursor).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(cursor).not.toMatch(/P1|Partner/);
    const next = await run(PARTNERS, { first: 2, after: cursor }, ctx);
    expect(next.data.partners.edges.map((e: { node: { code: string } }) => e.node.code)).toEqual([
      'P2',
      'P3',
    ]);
    expect(next.data.partners.pageInfo.hasPreviousPage).toBe(true);
  });

  it('REQ-API-002 a negative first is a GraphQL error', async () => {
    const result = await run(PARTNERS, { first: -1 }, withPartners(3));
    expect(result.errors?.[0]?.message).toMatch(/>=0/);
  });

  it('REQ-API-002 nested code list entries page the same way', async () => {
    const result = await run(
      `query ($id: ID!) { codeList(id: $id) { entries(first: 2, search: "k") { edges { node { key } } pageInfo { hasNextPage } } } }`,
      { id: FIXTURE_IDS.codeList[0] },
    );
    expect(result.errors).toBeUndefined();
    expect(result.data.codeList.entries.edges).toEqual([{ node: { key: 'KG' } }]);
  });
});
