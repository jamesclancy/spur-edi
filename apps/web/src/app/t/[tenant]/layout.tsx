import type { ReactNode } from 'react';
import { AppShell } from '../../../components/app-shell';
import { NotAuthorized } from '../../../components/not-authorized';
import { TenantProviders } from '../../../components/providers';
import { membershipFor } from './membership';

/** Tenant scope from the URL (REQ-WEB-003): members get the shell, others the not-authorized page. */
export default async function TenantLayout({
  params,
  children,
}: {
  params: Promise<{ tenant: string }>;
  children: ReactNode;
}) {
  const { tenant } = await params;
  const { me, membership } = await membershipFor(tenant);
  if (!membership) {
    return (
      <main id="main">
        <NotAuthorized what={`the tenant “${tenant}”`} />
      </main>
    );
  }
  return (
    <TenantProviders tenant={tenant} role={membership.role}>
      <AppShell
        tenant={tenant}
        role={membership.role}
        userName={me.user.name ?? me.user.email}
        tenants={me.memberships.map((m) => ({ slug: m.tenant.slug, name: m.tenant.name }))}
      >
        {children}
      </AppShell>
    </TenantProviders>
  );
}
