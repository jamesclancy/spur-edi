import type { PartnerGroupSummary } from '../components/config/partners-screen';
import { ConfigPartnerGroupsQuery } from '../lib/config-documents';
import { serverQuery } from './graphql';

/**
 * Partner groups and the partners that can be members. CR-024: the schema has no group list, so
 * groups are collected from the partners they contain.
 */
export async function loadPartnerGroups(tenant: string): Promise<{
  groups: PartnerGroupSummary[];
  allPartners: { id: string; code: string; name: string }[];
}> {
  const all = await serverQuery(ConfigPartnerGroupsQuery, undefined, { tenant });
  const groups = new Map<string, PartnerGroupSummary>();
  for (const { node } of all.partners.edges) {
    for (const g of node.groups) {
      groups.set(g.id, {
        id: g.id,
        code: g.code,
        name: g.name,
        memberIds: g.members.map((m) => m.id),
      });
    }
  }
  return {
    groups: [...groups.values()].sort((a, b) => a.code.localeCompare(b.code)),
    allPartners: all.partners.edges.map(({ node }) => ({
      id: node.id,
      code: node.code,
      name: node.name,
    })),
  };
}
