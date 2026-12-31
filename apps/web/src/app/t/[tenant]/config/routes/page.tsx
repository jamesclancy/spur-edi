import { RoutesScreen } from '../../../../../components/config/routes-screen';
import { scopedRefusal } from '../../../../../components/screen-placeholder';
import { showArchived } from '../../../../../lib/archive';
import { ConfigRoutesQuery } from '../../../../../lib/routing-documents';
import { serverQuery } from '../../../../../server/graphql';
import { loadRoutingChoices } from '../../../../../server/routing-options';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Routes' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

// SPEC-Q-147: every member sees the screen; below Developer it is read-only (AC10, section 15).
/** Routes (section 14). `routes` takes no filter, so search and active apply to the list here. */
export default async function RoutesPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const query = await searchParams;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const refused = await scopedRefusal(tenant, ['config', 'routes']);
  if (refused) return refused;
  const [data, choices] = await Promise.all([
    serverQuery(ConfigRoutesQuery, { includeArchived: showArchived(query) }, { tenant }),
    loadRoutingChoices(tenant),
  ]);
  const search = one(query.search)?.toLowerCase();
  const active = one(query.active);
  const routes = data.routes.filter(
    (r) =>
      (!search || `${r.code} ${r.name}`.toLowerCase().includes(search)) &&
      (active === undefined || String(r.active) === active),
  );
  return <RoutesScreen routes={routes} choices={choices} />;
}
