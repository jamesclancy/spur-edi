import type { PartnerGroupSummary } from '../components/config/partners-screen';
import { ConfigPartnerGroupsQuery } from '../lib/config-documents';
import { serverQuery } from './graphql';

/**
 * Partner groups and the partners that can be members. CR-024: the schema has no group list, so
 * groups are collected from the partners they contain. REQ-API-007: selecting `groups { members }`
 * exceeds the cost limit, so a group's members are the partners that list it, and every page of
 * partners is read so that member lists are complete (a save replaces them with `memberIds`).
 */
export async function loadPartnerGroups(tenant: string): Promise<{
  groups: PartnerGroupSummary[];
  allPartners: { id: string; code: string; name: string }[];
}> {
  const groups = new Map<string, PartnerGroupSummary>();
  const allPartners: { id: string; code: string; name: string }[] = [];
  let after: string | undefined;
  for (;;) {
    const { partners } = await serverQuery(ConfigPartnerGroupsQuery, { after }, { tenant });
    for (const { node } of partners.edges) {
      allPartners.push({ id: node.id, code: node.code, name: node.name });
      for (const g of node.groups) {
        const group = groups.get(g.id) ?? { id: g.id, code: g.code, name: g.name, memberIds: [] };
        group.memberIds.push(node.id);
        groups.set(g.id, group);
      }
    }
    const next = partners.pageInfo.endCursor;
    if (!partners.pageInfo.hasNextPage || !next || next === after) break;
    after = next;
  }
  return {
    groups: [...groups.values()].sort((a, b) => a.code.localeCompare(b.code)),
    allPartners,
  };
}
