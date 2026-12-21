import { roleAtLeast } from '@spur/ui';
import { notFound } from 'next/navigation';
import { membershipFor } from '../app/t/[tenant]/membership';
import { screenForPath } from '../lib/nav';
import { NotAuthorized } from './not-authorized';

/** Placeholder for a section 14 screen until its work package (WP-507 to WP-512) lands. */
export async function ScreenPlaceholder({ tenant, path }: { tenant: string; path: string[] }) {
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
      <p className="mt-2 text-fg-muted">This screen is not built yet.</p>
    </>
  );
}
