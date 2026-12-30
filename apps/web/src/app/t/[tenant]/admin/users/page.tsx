import { TenantMcpPayloadSetting } from '../../../../../components/admin/tenant-mcp-payload-setting';
import { TenantMfaSetting } from '../../../../../components/admin/tenant-mfa-setting';
import { UsersScreen } from '../../../../../components/admin/users-screen';
import { ScreenGate } from '../../../../../components/screen-placeholder';
import { AdminMembersQuery, TenantMcpPayloadAccessQuery } from '../../../../../lib/admin-documents';
import { AdminInvitationsQuery } from '../../../../../lib/invitations';
import { systemClock } from '../../../../../server/clock';
import { serverQuery } from '../../../../../server/graphql';
import { loadPartnerGroups } from '../../../../../server/partner-groups';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Users' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

/**
 * Members of the tenant, one server page at a time (REQ-WEB-005), and its pending invitations
 * (WP-805), with the partner groups the scope editor offers (WP-808); fetched only for admins.
 */
async function Members({ tenant, after }: { tenant: string; after: string | undefined }) {
  const [{ members }, { invitations }, groups] = await Promise.all([
    serverQuery(AdminMembersQuery, { first: 50, after }, { tenant }),
    serverQuery(AdminInvitationsQuery, {}, { tenant }),
    loadPartnerGroups(tenant),
  ]);
  return (
    <UsersScreen
      members={members.edges.map((e) => e.node)}
      pageInfo={members.pageInfo}
      invitations={invitations}
      groups={groups.map(({ id, code, name }) => ({ id, code, name }))}
      now={systemClock.now().toISOString()}
    />
  );
}

/** CR-094: the tenant's MCP payload access, asked only when an admin opens the screen. */
async function McpPayload({ tenant }: { tenant: string }) {
  const { me } = await serverQuery(TenantMcpPayloadAccessQuery, {}, { tenant });
  const enabled = me.memberships.find((m) => m.tenant.slug === tenant)?.tenant.mcpPayloadAccess;
  return <TenantMcpPayloadSetting enabled={enabled === true} />;
}

/**
 * Users (section 14 Users and keys, Admin): the tenant's MFA requirement (CR-041), its MCP
 * payload access (CR-094) and its members.
 * The gate shows others the not-authorized page.
 */
export default async function UsersPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const after = one((await searchParams).after);
  const { membership } = await membershipFor(tenant);
  return (
    <ScreenGate tenant={tenant} path={['admin', 'users']}>
      <TenantMfaSetting required={membership?.tenant.mfaRequired === true} />
      <McpPayload tenant={tenant} />
      <Members tenant={tenant} after={after} />
    </ScreenGate>
  );
}
