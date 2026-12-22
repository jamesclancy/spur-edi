import { RoutingOptionsQuery, RoutingPartnersQuery } from '../lib/routing-documents';
import { type RoutingChoices, type RoutingPartner, routingChoices } from '../lib/routing-forms';
import { serverQuery } from './graphql';

/**
 * The channels, partners, groups, profiles and mappings the route and rule forms offer.
 * REQ-API-007: partners are read 100 a page, every page, so that the whole query stays under the
 * cost limit.
 */
export async function loadRoutingChoices(tenant: string): Promise<RoutingChoices> {
  const [options, partners] = await Promise.all([
    serverQuery(RoutingOptionsQuery, undefined, { tenant }),
    loadRoutingPartners(tenant),
  ]);
  return routingChoices(options, partners);
}

async function loadRoutingPartners(tenant: string): Promise<RoutingPartner[]> {
  const nodes: RoutingPartner[] = [];
  let after: string | undefined;
  for (;;) {
    const { partners } = await serverQuery(RoutingPartnersQuery, { after }, { tenant });
    for (const { node } of partners.edges) nodes.push(node);
    const next = partners.pageInfo.endCursor;
    if (!partners.pageInfo.hasNextPage || !next || next === after) break;
    after = next;
  }
  return nodes;
}
