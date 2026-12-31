import { ItemNotFound } from '../../../../../../components/config/item-not-found';
import { RouteItem } from '../../../../../../components/config/routes-screen';
import { scopedRefusal } from '../../../../../../components/screen-placeholder';
import { ConfigRoutesQuery } from '../../../../../../lib/routing-documents';
import { serverQuery } from '../../../../../../server/graphql';
import { loadRoutingChoices } from '../../../../../../server/routing-options';
import { membershipFor } from '../../../membership';

export const metadata = { title: 'Route' };

type Props = { params: Promise<{ tenant: string; id: string }> };

// SPEC-Q-147: every member sees the route; below Developer it is read-only (Q-151).
/** One route (Q-140). The schema has no `route(id)`, so the route is found in `routes`. */
export default async function RoutePage({ params }: Props) {
  const { tenant, id } = await params;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const refused = await scopedRefusal(tenant, ['config', 'routes']);
  if (refused) return refused;
  const [data, choices] = await Promise.all([
    // CR-087: an archived route keeps its page, with Restore.
    serverQuery(ConfigRoutesQuery, { includeArchived: true }, { tenant }),
    loadRoutingChoices(tenant),
  ]);
  const route = data.routes.find((r) => r.id === id);
  if (!route)
    return (
      <ItemNotFound what="Route" listHref={`/t/${encodeURIComponent(tenant)}/config/routes`} />
    );
  return <RouteItem route={route} choices={choices} />;
}
