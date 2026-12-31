import { PartnersScreen } from '../../../../../components/config/partners-screen';
import { showArchived } from '../../../../../lib/archive';
import { ConfigPartnersQuery } from '../../../../../lib/config-documents';
import { FORM_SCHEMAS } from '../../../../../lib/generated-forms';
import { serverQuery } from '../../../../../server/graphql';
import { loadPartnerGroups } from '../../../../../server/partner-groups';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Partners' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

// SPEC-Q-147: every member sees the screen; below Developer it is read-only (AC10, section 15).
/** Partners (section 14): search, active and group filters and the cursor live in the URL. */
export default async function PartnersPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const query = await searchParams;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const active = one(query.active);
  const archived = showArchived(query);
  const [page, groups] = await Promise.all([
    serverQuery(
      ConfigPartnersQuery,
      {
        filter: {
          search: one(query.search),
          active: active === 'true' ? true : active === 'false' ? false : undefined,
          groupId: one(query.group),
        },
        first: 50,
        after: one(query.after),
        includeArchived: archived,
      },
      { tenant },
    ),
    // REQ-SEC-015, Q-1041: `partnerGroups` answers FORBIDDEN to a scoped member.
    membership.scope == null ? loadPartnerGroups(tenant, archived) : [],
  ]);
  return (
    <PartnersScreen
      partners={page.partners.edges.map((e) => e.node)}
      pageInfo={page.partners.pageInfo}
      groups={groups}
      partnerSchema={FORM_SCHEMAS.partner}
      envelopeSchemas={FORM_SCHEMAS.envelope}
    />
  );
}
