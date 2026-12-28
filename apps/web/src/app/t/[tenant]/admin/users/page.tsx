import { TenantMfaSetting } from '../../../../../components/admin/tenant-mfa-setting';
import { UsersScreen } from '../../../../../components/admin/users-screen';
import { ScreenGate } from '../../../../../components/screen-placeholder';
import { AdminMembersQuery } from '../../../../../lib/admin-documents';
import { serverQuery } from '../../../../../server/graphql';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Users' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

/** Members of the tenant, one server page at a time (REQ-WEB-005); fetched only for admins. */
async function Members({ tenant, after }: { tenant: string; after: string | undefined }) {
  const { members } = await serverQuery(AdminMembersQuery, { first: 50, after }, { tenant });
  return <UsersScreen members={members.edges.map((e) => e.node)} pageInfo={members.pageInfo} />;
}

/**
 * Users (section 14 Users and keys, Admin): the tenant's MFA requirement (CR-041) and its members.
 * The gate shows others the not-authorized page.
 */
export default async function UsersPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const after = one((await searchParams).after);
  const { membership } = await membershipFor(tenant);
  return (
    <ScreenGate tenant={tenant} path={['admin', 'users']}>
      <TenantMfaSetting required={membership?.tenant.mfaRequired === true} />
      <Members tenant={tenant} after={after} />
    </ScreenGate>
  );
}
