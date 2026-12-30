import { notFound } from 'next/navigation';
import { type ReactElement, type ReactNode, Suspense } from 'react';
import { membershipFor } from '../app/t/[tenant]/membership';
import { screenAllowed, screenForPath } from '../lib/nav';
import { NotAuthorized } from './not-authorized';

/**
 * The not-authorized page when a partner-scoped member opens a screen outside their scope
 * (REQ-SEC-015, WP-808), else null. Pages that read data call it before their first query, so a
 * direct visit makes no request the API would refuse.
 */
export async function scopedRefusal(tenant: string, path: string[]): Promise<ReactElement | null> {
  const screen = screenForPath(path);
  const { membership } = await membershipFor(tenant);
  if (!screen || !membership || membership.scope == null) return null;
  return screenAllowed(screen, membership.role, true) ? null : (
    <NotAuthorized what={`the ${screen.title} screen`} />
  );
}

/**
 * A section 14 screen's heading and content, for members at or above its minimum role and, for a
 * partner-scoped member, inside the scoped screens (REQ-SEC-015).
 */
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
  if (!screenAllowed(screen, membership.role, membership.scope != null)) {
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
