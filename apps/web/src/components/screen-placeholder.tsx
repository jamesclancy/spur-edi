import { roleAtLeast } from '@spur/ui';
import { notFound } from 'next/navigation';
import { type ReactNode, Suspense } from 'react';
import { membershipFor } from '../app/t/[tenant]/membership';
import { screenForPath } from '../lib/nav';
import { NotAuthorized } from './not-authorized';

/** A section 14 screen's heading and content, for members at or above its minimum role. */
export async function ScreenGate({
  tenant,
  path,
  children,
}: {
  tenant: string;
  path: string[];
  children: ReactNode;
}) {
  const screen = screenForPath(path);
  if (!screen) notFound();
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout already shows the not-authorized page
  if (!roleAtLeast(membership.role, screen.minRole)) {
    return <NotAuthorized what={`the ${screen.title} screen`} />;
  }
  return (
    <>
      <h1 className="text-2xl font-semibold">{screen.title}</h1>
      <Suspense>{children}</Suspense>
    </>
  );
}

/** Placeholder for a section 14 screen until its work package (WP-507 to WP-512) lands. */
export async function ScreenPlaceholder({ tenant, path }: { tenant: string; path: string[] }) {
  return (
    <ScreenGate tenant={tenant} path={path}>
      <p className="mt-2 text-fg-muted">This screen is not built yet.</p>
    </ScreenGate>
  );
}
