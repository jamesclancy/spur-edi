import { can } from '@spur/ui';
import { NewPartnerFromModel } from '../../../../../../components/config/new-from-model-flow';
import { NotAuthorized } from '../../../../../../components/not-authorized';
import { FORM_SCHEMAS } from '../../../../../../lib/generated-forms';
import { loadDiscovery, loadModelCandidates } from '../../../../../../server/new-from-model';
import { membershipFor } from '../../../membership';

export const metadata = { title: 'New partner from a model' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

/**
 * WP-828 (REQ-WEB-012, Q-968): the guided flow. Hidden below Developer and for partner-scoped
 * members, who cannot create config (REQ-WEB-004, REQ-SEC-015); the API enforces both anyway.
 */
export default async function NewPartnerFromModelPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const query = await searchParams;
  const { me, membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  if (!can(membership.role, 'editConfig') || membership.scope != null) {
    return <NotAuthorized what="the new partner flow" />;
  }
  const model = one(query.model);
  const [discovery, candidates] = await Promise.all([
    model ? loadDiscovery(tenant, model) : null,
    model ? [] : loadModelCandidates(tenant, one(query.search)),
  ]);
  return (
    <NewPartnerFromModel
      userId={me.user.id}
      discovery={discovery}
      candidates={candidates}
      requested={model}
      schemas={{ partner: FORM_SCHEMAS.partner, channels: FORM_SCHEMAS.channels }}
    />
  );
}
