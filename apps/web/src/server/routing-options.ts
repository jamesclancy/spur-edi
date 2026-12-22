import { RoutingOptionsQuery } from '../lib/routing-documents';
import { type RoutingChoices, routingChoices } from '../lib/routing-forms';
import { serverQuery } from './graphql';

/** The channels, partners, groups, profiles and mappings the route and rule forms offer. */
export async function loadRoutingChoices(tenant: string): Promise<RoutingChoices> {
  return routingChoices(await serverQuery(RoutingOptionsQuery, undefined, { tenant }));
}
