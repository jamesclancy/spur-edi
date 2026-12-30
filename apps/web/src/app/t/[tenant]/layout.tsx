import type { ReactNode } from 'react';
import { AppShell } from '../../../components/app-shell';
import { MfaRequired } from '../../../components/mfa-required';
import { NotAuthorized } from '../../../components/not-authorized';
import { TenantProviders } from '../../../components/providers';
import { isMfaRequired } from '../../../lib/graphql';
import { ShellMeQuery } from '../../../lib/me-query';
import { serverQuery } from '../../../server/graphql';
import { membershipFor } from './membership';

/**
 * CR-041: true when the API refuses this session for the tenant because it requires MFA. Only a
 * tenant that requires it is asked, with one tenant-scoped request; the API enforces the policy
 * on every request either way, so this only chooses what the console shows.
 */
/**
 * `membershipFor`, or null when the API refuses even the unscoped `me` with MFA_REQUIRED: a user
 * with a single membership is scoped to it, so that tenant requires MFA (CR-041).
 */
async function membershipOrMfa(tenant: string) {
  try {
    return await membershipFor(tenant);
  } catch (error) {
    if (isMfaRequired(error)) return null;
    throw error;
  }
}

async function mfaMissing(tenant: string, required: boolean): Promise<boolean> {
  if (!required) return false;
  try {
    await serverQuery(ShellMeQuery, undefined, { tenant });
    return false;
  } catch (error) {
    if (isMfaRequired(error)) return true;
    throw error;
  }
}

/**
 * Tenant scope from the URL (REQ-WEB-003): members get the shell, others the not-authorized page,
 * and a session without MFA in a tenant that requires it the MFA-required page (CR-041).
 */
export default async function TenantLayout({
  params,
  children,
}: {
  params: Promise<{ tenant: string }>;
  children: ReactNode;
}) {
  const { tenant } = await params;
  const found = await membershipOrMfa(tenant);
  if (found === null) {
    // Which tenant the user belongs to is not known here, so the page names none.
    return (
      <main id="main">
        <MfaRequired />
      </main>
    );
  }
  const { me, membership } = found;
  if (!membership) {
    return (
      <main id="main">
        <NotAuthorized what={`the tenant “${tenant}”`} />
      </main>
    );
  }
  if (await mfaMissing(tenant, membership.tenant.mfaRequired === true)) {
    return (
      <main id="main">
        <MfaRequired tenant={tenant} />
      </main>
    );
  }
  const scoped = membership.scope != null;
  return (
    <TenantProviders tenant={tenant} role={membership.role} scoped={scoped}>
      <AppShell
        tenant={tenant}
        role={membership.role}
        scoped={scoped}
        userName={me.user.name ?? me.user.email}
        tenants={me.memberships.map((m) => ({ slug: m.tenant.slug, name: m.tenant.name }))}
      >
        {children}
      </AppShell>
    </TenantProviders>
  );
}
