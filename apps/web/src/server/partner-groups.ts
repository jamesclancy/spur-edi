import type { PartnerGroupSummary } from '../components/config/partners-screen';
import { ConfigPartnerGroupsQuery } from '../lib/config-documents';
import { serverQuery } from './graphql';

/**
 * Every partner group of the tenant from `partnerGroups`, groups with no members
 * included, with their members. Every page is read, so member lists are complete (a save replaces
 * them with `memberIds`). REQ-API-007: a page of 200 with `members { id code name }` costs 7,801.
 */
export async function loadPartnerGroups(tenant: string): Promise<PartnerGroupSummary[]> {
  const groups: PartnerGroupSummary[] = [];
  let after: string | undefined;
  for (;;) {
    const { partnerGroups } = await serverQuery(ConfigPartnerGroupsQuery, { after }, { tenant });
    for (const { node } of partnerGroups.edges) {
      groups.push({
        id: node.id,
        code: node.code,
        name: node.name,
        members: node.members,
        memberIds: node.members.map((m) => m.id),
      });
    }
    const next = partnerGroups.pageInfo.endCursor;
    if (!partnerGroups.pageInfo.hasNextPage || !next || next === after) break;
    after = next;
  }
  return groups;
}
