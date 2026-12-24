import { getNamedType, isObjectType } from 'graphql';
import { describe, expect, it } from 'vitest';
import { createMockWorld, FIXTURE_IDS } from '../src/mocks/fixtures.ts';
import { keysetPage } from '../src/schema/common.ts';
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

describe('keyset pages over a store that stops short (REQ-API-002, CR-033)', () => {
  /** A store read that stops after each `step` items it scans and returns only matches. */
  function sparseStore(items: { id: number; match: boolean }[], step: number) {
    return async (after: string | null, limit: number) => {
      let at = after === null ? 0 : Number(after);
      const found: number[] = [];
      const stop = Math.min(items.length, at + step);
      for (; at < stop && found.length < limit; at++) {
        const item = items[at];
        if (item?.match) found.push(item.id);
      }
      const more = at < items.length;
      return { items: found, endCursor: more ? String(at) : null, hasNextPage: more };
    };
  }

  async function drain(read: ReturnType<typeof sparseStore>, first: number) {
    const ids: number[] = [];
    let after: string | null = null;
    for (let pages = 0; pages < 100; pages++) {
      const page: Awaited<ReturnType<typeof keysetPage<number>>> = await keysetPage<number>(
        { first, after },
        read,
      );
      ids.push(...page.edges.map((e) => e.node));
      if (!page.pageInfo.hasNextPage) return ids;
      // Relay clients continue from endCursor; it must be set whenever there is a next page.
      expect(page.pageInfo.endCursor).not.toBeNull();
      after = page.pageInfo.endCursor;
    }
    throw new Error('did not finish');
  }

  it('CR-033 REQ-API-002 AC13 an empty page with a next page still gives an endCursor', async () => {
    const items = Array.from({ length: 31 }, (_, i) => ({ id: i, match: i === 30 }));
    const read = sparseStore(items, 10);
    const page = await keysetPage<number>({ first: 2 }, read);
    expect(page.edges).toEqual([]);
    expect(page.pageInfo.hasNextPage).toBe(true);
    expect(page.pageInfo.endCursor).not.toBeNull();
    expect(await drain(read, 2)).toEqual([30]);
  });

  it('CR-033 REQ-API-002 AC13 a middle-edge cursor that reads back fewer items still resumes', async () => {
    // First read returns 3 matches from the first 10 scanned; resuming after the first edge
    // re-reads with a smaller limit and the store may stop short of the skipped items.
    let calls = 0;
    const read = async (after: string | null, limit: number) => {
      calls++;
      if (after === null && calls === 1)
        return { items: [1, 2, 3], endCursor: '10', hasNextPage: true };
      if (after === null) return { items: [1], endCursor: '5', hasNextPage: true };
      return {
        items: after === '5' ? [2, 3].slice(0, limit) : [],
        endCursor: null,
        hasNextPage: false,
      };
    };
    const first = await keysetPage<number>({ first: 3 }, read);
    const mid = first.edges[1]?.cursor ?? null;
    const resumed = await keysetPage<number>({ first: 2, after: mid }, read);
    expect(resumed.edges).toEqual([]);
    expect(resumed.pageInfo.hasNextPage).toBe(true);
    expect(resumed.pageInfo.endCursor).not.toBeNull();
    const next = await keysetPage<number>({ first: 2, after: resumed.pageInfo.endCursor }, read);
    expect(next.edges.map((e) => e.node)).toEqual([2, 3]);
  });

  it('REQ-API-002 drains every match across short store pages', async () => {
    const items = Array.from({ length: 95 }, (_, i) => ({ id: i, match: i % 7 === 0 }));
    const want = items.filter((i) => i.match).map((i) => i.id);
    for (const first of [1, 2, 3, 50]) {
      expect(await drain(sparseStore(items, 10), first)).toEqual(want);
    }
  });
});
