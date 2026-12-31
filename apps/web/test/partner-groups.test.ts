import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigPartnerGroupsQuery } from '../src/gql/graphql';
import { loadPartnerGroups } from '../src/server/partner-groups';

const serverQuery = vi.fn();
vi.mock('../src/server/graphql', () => ({ serverQuery: (...a: unknown[]) => serverQuery(...a) }));

type Node = ConfigPartnerGroupsQuery['partnerGroups']['edges'][number]['node'];

const globex = { id: 'p1', code: 'GLOBEX', name: 'Globex' };
const initech = { id: 'p2', code: 'INITECH', name: 'Initech' };

const page = (nodes: Node[], endCursor: string | null, hasNextPage: boolean) => ({
  partnerGroups: { pageInfo: { hasNextPage, endCursor }, edges: nodes.map((node) => ({ node })) },
});

describe('WP-530 REQ-API-007 partner groups from partnerGroups', () => {
  beforeEach(() => serverQuery.mockReset());

  it('WP-530 AC4 REQ-API-007 reads every page of partnerGroups, empty groups included', async () => {
    serverQuery
      .mockResolvedValueOnce(
        page(
          [
            { archivedAt: null, id: 'g1', code: 'ALPHA', name: 'Alpha', members: [] },
            {
              archivedAt: null,
              id: 'g2',
              code: 'RETAIL',
              name: 'Retail',
              members: [globex, initech],
            },
          ],
          'c2',
          true,
        ),
      )
      .mockResolvedValueOnce(
        page(
          [{ archivedAt: null, id: 'g3', code: 'ZULU', name: 'Zulu', members: [initech] }],
          'c3',
          false,
        ),
      );
    const groups = await loadPartnerGroups('acme');
    expect(serverQuery.mock.calls.map((c) => c[1])).toEqual([
      { after: undefined, includeArchived: false },
      { after: 'c2', includeArchived: false },
    ]);
    expect(serverQuery.mock.calls[0]?.[2]).toEqual({ tenant: 'acme' });
    expect(groups).toEqual([
      { id: 'g1', code: 'ALPHA', name: 'Alpha', archivedAt: null, members: [], memberIds: [] },
      {
        id: 'g2',
        code: 'RETAIL',
        name: 'Retail',
        archivedAt: null,
        members: [globex, initech],
        memberIds: ['p1', 'p2'],
      },
      {
        id: 'g3',
        code: 'ZULU',
        name: 'Zulu',
        archivedAt: null,
        members: [initech],
        memberIds: ['p2'],
      },
    ]);
  });

  it('WP-530 REQ-API-007 stops when a page reports more without a new cursor', async () => {
    serverQuery.mockResolvedValue(page([], null, true));
    await expect(loadPartnerGroups('acme')).resolves.toEqual([]);
    expect(serverQuery).toHaveBeenCalledTimes(1);
  });
});

describe('WP-530 AC7 the interim limits are gone', () => {
  it('WP-530 AC7 no change request marker for the partner group list remains in apps/web', () => {
    const marker = ['CR', '024'].join('-');
    const root = fileURLToPath(new URL('..', import.meta.url));
    const files = ['src', 'test', 'e2e'].flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
        .filter((f) => /\.(ts|tsx)$/.test(f) && !f.startsWith('gql'))
        .map((f) => join(root, dir, f)),
    );
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((f) => readFileSync(f, 'utf8').includes(marker))).toEqual([]);
  });
});
