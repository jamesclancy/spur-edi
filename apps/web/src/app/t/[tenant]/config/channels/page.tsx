import { ChannelsScreen } from '../../../../../components/config/channels-screen';
import { scopedRefusal } from '../../../../../components/screen-placeholder';
import { showArchived } from '../../../../../lib/archive';
import { ConfigChannelsQuery } from '../../../../../lib/config-documents';
import { FORM_SCHEMAS } from '../../../../../lib/generated-forms';
import { serverQuery } from '../../../../../server/graphql';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Channels' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

// SPEC-Q-147: every member sees the screen; below Developer it is read-only (AC10, section 15).
/** Channels (section 14): direction filters on the server, type on the returned list. */
export default async function ChannelsPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const query = await searchParams;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const refused = await scopedRefusal(tenant, ['config', 'channels']);
  if (refused) return refused;
  const direction = one(query.direction);
  const type = one(query.type);
  const data = await serverQuery(
    ConfigChannelsQuery,
    {
      direction: direction === 'IN' || direction === 'OUT' ? direction : null,
      includeArchived: showArchived(query),
    },
    { tenant },
  );
  return (
    <ChannelsScreen
      channels={data.channels.filter((c) => !type || c.type === type)}
      egressAddresses={data.egressAddresses}
      schemas={FORM_SCHEMAS.channels}
    />
  );
}
