import { roleAtLeast } from '@spur/ui';
import { CountersScreen } from '../../../../../components/config/counters-screen';
import { NotAuthorized } from '../../../../../components/not-authorized';
import { ConfigCountersQuery } from '../../../../../lib/counter-documents';
import { serverQuery } from '../../../../../server/graphql';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Counters and state' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

// SPEC-Q-225 (decided): WP-524 opens this screen to every role, read-only, with reset Admin only.
// Until it lands the API reads counters for Developer and Admin only, so the Developer gate stays.
/** Counters and state (section 14): counters by key prefix; reset is admin only (REQ-CNT-002). */
export default async function CountersPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const query = await searchParams;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  if (!roleAtLeast(membership.role, 'DEVELOPER')) {
    return <NotAuthorized what="the Counters and state screen" />;
  }
  const data = await serverQuery(ConfigCountersQuery, { prefix: one(query.prefix) }, { tenant });
  return <CountersScreen counters={data.counters} />;
}
