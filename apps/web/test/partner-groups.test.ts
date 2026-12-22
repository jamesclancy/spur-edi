import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigPartnerGroupsQuery } from '../src/gql/graphql';
import { loadPartnerGroups } from '../src/server/partner-groups';

const serverQuery = vi.fn();
vi.mock('../src/server/graphql', () => ({ serverQuery: (...a: unknown[]) => serverQuery(...a) }));

const retail = { id: 'g2', code: 'RETAIL', name: 'Retail' };
const alpha = { id: 'g1', code: 'ALPHA', name: 'Alpha' };

const page = (
  nodes: ConfigPartnerGroupsQuery['partners']['edges'][number]['node'][],
  endCursor: string | null,
  hasNextPage: boolean,
): ConfigPartnerGroupsQuery => ({
  partners: { pageInfo: { hasNextPage, endCursor }, edges: nodes.map((node) => ({ node })) },
});

describe('REQ-API-007 CR-024 partner groups from partners', () => {
  beforeEach(() => serverQuery.mockReset());

  it('REQ-API-007 derives members from every page of partners without selecting members', async () => {
    serverQuery
      .mockResolvedValueOnce(
        page(
          [
            { id: 'p1', code: 'GLOBEX', name: 'Globex', groups: [retail] },
            { id: 'p2', code: 'INITECH', name: 'Initech', groups: [retail, alpha] },
          ],
          'c2',
          true,
        ),
      )
      .mockResolvedValueOnce(
        page([{ id: 'p3', code: 'UMBRELLA', name: 'Umbrella', groups: [alpha] }], 'c3', false),
      );
    const { groups, allPartners } = await loadPartnerGroups('acme');
    expect(serverQuery.mock.calls.map((c) => c[1])).toEqual([
      { after: undefined },
      { after: 'c2' },
    ]);
    expect(serverQuery.mock.calls[0]?.[2]).toEqual({ tenant: 'acme' });
    expect(groups).toEqual([
      { ...alpha, memberIds: ['p2', 'p3'] },
      { ...retail, memberIds: ['p1', 'p2'] },
    ]);
    expect(allPartners.map((p) => p.code)).toEqual(['GLOBEX', 'INITECH', 'UMBRELLA']);
  });

  it('REQ-API-007 stops when a page reports more without a new cursor', async () => {
    serverQuery.mockResolvedValue(page([], null, true));
    await expect(loadPartnerGroups('acme')).resolves.toEqual({ groups: [], allPartners: [] });
    expect(serverQuery).toHaveBeenCalledTimes(1);
  });
});
