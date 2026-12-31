import { ItemNotFound } from '../../../../../../components/config/item-not-found';
import { PartnerItem } from '../../../../../../components/config/partners-screen';
import { ConfigPartnerQuery } from '../../../../../../lib/config-documents';
import { FORM_SCHEMAS } from '../../../../../../lib/generated-forms';
import {
  type ChecklistItem,
  goLiveChecklist,
  goLiveVariables,
  PartnerGoLiveQuery,
} from '../../../../../../lib/go-live';
import { systemClock } from '../../../../../../server/clock';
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
  const scoped = membership.scope != null;
  const now = systemClock.now();
  const [data, groups, goLiveData] = await Promise.all([
    serverQuery(ConfigPartnerQuery, { id }, { tenant }),
    // REQ-SEC-015, Q-1041: `partnerGroups` answers FORBIDDEN to a scoped member.
    scoped ? [] : loadPartnerGroups(tenant),
    // WP-829, SPEC-Q-1089: the checklist reads routes, channels and rules, which a scoped member
    // may not read, so it is not asked for. A failure leaves the rest of the page working.
    scoped
      ? undefined
      : serverQuery(PartnerGoLiveQuery, goLiveVariables(id, now), { tenant }).catch(
          () => 'unavailable' as const,
        ),
  ]);
  if (!data.partner) {
    return (
      <ItemNotFound what="Partner" listHref={`/t/${encodeURIComponent(tenant)}/config/partners`} />
    );
  }
  let goLive: ChecklistItem[] | 'unavailable' | undefined;
  if (goLiveData === undefined || goLiveData === 'unavailable') goLive = goLiveData;
  else goLive = goLiveChecklist({ tenant, partner: data.partner, data: goLiveData, now });
  return (
    <PartnerItem
      partner={data.partner}
      goLive={goLive}
      groups={groups}
      partnerSchema={FORM_SCHEMAS.partner}
      envelopeSchemas={FORM_SCHEMAS.envelope}
    />
  );
}
