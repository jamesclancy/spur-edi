import { ItemNotFound } from '../../../../../../components/config/item-not-found';
import { PartnerItem } from '../../../../../../components/config/partners-screen';
import { ConfigPartnerQuery } from '../../../../../../lib/config-documents';
import { FORM_SCHEMAS } from '../../../../../../lib/generated-forms';
import { serverQuery } from '../../../../../../server/graphql';
import { loadPartnerGroups } from '../../../../../../server/partner-groups';
import { membershipFor } from '../../../membership';

export const metadata = { title: 'Partner' };

type Props = { params: Promise<{ tenant: string; id: string }> };

// SPEC-Q-147: every member sees the partner; below Developer it is read-only (Q-151).
/** One partner (Q-140), in the same form and tabs as the Partners screen's dialog. */
export default async function PartnerPage({ params }: Props) {
  const { tenant, id } = await params;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const [data, groups] = await Promise.all([
    serverQuery(ConfigPartnerQuery, { id }, { tenant }),
    // REQ-SEC-015, Q-1041: `partnerGroups` answers FORBIDDEN to a scoped member.
    membership.scope == null ? loadPartnerGroups(tenant) : [],
  ]);
  if (!data.partner) {
    return (
      <ItemNotFound what="Partner" listHref={`/t/${encodeURIComponent(tenant)}/config/partners`} />
    );
  }
  return (
    <PartnerItem
      partner={data.partner}
      groups={groups}
      partnerSchema={FORM_SCHEMAS.partner}
      envelopeSchemas={FORM_SCHEMAS.envelope}
    />
  );
}
