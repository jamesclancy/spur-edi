import { SignInScreen } from '../../../../../components/admin/sign-in-screen';
import { ScreenGate } from '../../../../../components/screen-placeholder';
import { TenantIdentityProviderQuery } from '../../../../../lib/sign-in';
import { serverQuery } from '../../../../../server/graphql';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Sign-in' };

type Props = { params: Promise<{ tenant: string }> };

/** The provider, fetched only once the gate has let an admin through. */
async function Provider({ tenant, mfaRequired }: { tenant: string; mfaRequired: boolean }) {
  const { tenantIdentityProvider } = await serverQuery(TenantIdentityProviderQuery, {}, { tenant });
  return <SignInScreen provider={tenantIdentityProvider ?? null} mfaRequired={mfaRequired} />;
}

/**
 * Sign-in (section 14, WP-810 deliverable 5, REQ-SEC-016): the tenant's own identity provider and
 * email domains. The gate shows others the not-authorized page.
 */
export default async function SignInAdminPage({ params }: Props) {
  const { tenant } = await params;
  const { membership } = await membershipFor(tenant);
  return (
    <ScreenGate tenant={tenant} path={['admin', 'sign-in']}>
      <Provider tenant={tenant} mfaRequired={membership?.tenant.mfaRequired === true} />
    </ScreenGate>
  );
}
