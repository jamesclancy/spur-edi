import { CountersScreen } from '../../../../../components/config/counters-screen';
import { scopedRefusal } from '../../../../../components/screen-placeholder';
import { ConfigCountersQuery } from '../../../../../lib/counter-documents';
import { serverQuery } from '../../../../../server/graphql';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Counters and state' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

/**
 * Counters and state (section 14): counters by key prefix for every role, read-only; the reset
 * control is admin only (REQ-CNT-002). Q-225 (decided 2026-12-22) opened it to every role.
 */
export default async function CountersPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const query = await searchParams;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const refused = await scopedRefusal(tenant, ['config', 'counters']);
  if (refused) return refused;
  const data = await serverQuery(ConfigCountersQuery, { prefix: one(query.prefix) }, { tenant });
  return <CountersScreen counters={data.counters} />;
}
