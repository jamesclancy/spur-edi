import { ChannelItem } from '../../../../../../components/config/channels-screen';
import { ItemNotFound } from '../../../../../../components/config/item-not-found';
import { scopedRefusal } from '../../../../../../components/screen-placeholder';
import { ConfigChannelsQuery } from '../../../../../../lib/config-documents';
import { FORM_SCHEMAS } from '../../../../../../lib/generated-forms';
import { serverQuery } from '../../../../../../server/graphql';
import { membershipFor } from '../../../membership';

export const metadata = { title: 'Channel' };

type Props = { params: Promise<{ tenant: string; id: string }> };

// SPEC-Q-147: every member sees the channel; below Developer it is read-only (Q-151).
/** One channel (Q-140). The schema has no `channel(id)`, so the channel is found in `channels`. */
export default async function ChannelPage({ params }: Props) {
  const { tenant, id } = await params;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const refused = await scopedRefusal(tenant, ['config', 'channels']);
  if (refused) return refused;
  // CR-087: an archived channel keeps its page, with Restore.
  const data = await serverQuery(
    ConfigChannelsQuery,
    { direction: null, includeArchived: true },
    { tenant },
  );
  const channel = data.channels.find((c) => c.id === id);
  if (!channel) {
    return (
      <ItemNotFound what="Channel" listHref={`/t/${encodeURIComponent(tenant)}/config/channels`} />
    );
  }
  return <ChannelItem channel={channel} schemas={FORM_SCHEMAS.channels} />;
}
