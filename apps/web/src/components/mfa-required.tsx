import { cn, focusRing } from '@spur/ui';
import Link from 'next/link';

/**
 * CR-041 section 4: the tenant requires multi-factor sign-in and this session did not use it.
 * Shown in place of the tenant's shell, with no tenant data (WP-711 AC7). Without `tenant` (the
 * API refused even the unscoped `me`, so the user's only tenant requires MFA) it names none.
 */
export function MfaRequired({ tenant }: { tenant?: string }) {
  return (
    <div className="mx-auto max-w-xl p-8">
      <h1 className="mb-2 text-2xl font-semibold">Multi-factor sign-in required</h1>
      <p className="mb-2">
        {tenant === undefined
          ? 'Your tenant requires multi-factor sign-in.'
          : `The tenant “${tenant}” requires multi-factor sign-in.`}
      </p>
      <p className="mb-4">
        Turn on multi-factor authentication (an authenticator app) with your identity provider, then
        sign out and sign in again.
      </p>
      <div className="flex items-center gap-4">
        <form action="/auth/logout" method="post">
          <button type="submit" className={cn('underline', focusRing)}>
            Sign out
          </button>
        </form>
        {tenant !== undefined && (
          <Link href="/" className="underline">
            Choose a tenant
          </Link>
        )}
      </div>
    </div>
  );
}
