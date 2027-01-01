import { Button, Input } from '@spur/ui';
import type { Metadata } from 'next';
import { safeReturnTo } from '../../lib/return-to';

// WP-805 AC5: `returnTo` may name an invitation page, so no request from here sends a referrer.
export const metadata: Metadata = { title: 'Sign in', referrer: 'no-referrer' };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/**
 * Sign-in (section 14, WP-810 AC4): the email first. `/auth/login` asks the API which provider
 * to offer and sends the user there or to the platform sign-in; this page names no domain.
 */
export default async function SignInPage({ searchParams }: Props) {
  const raw = (await searchParams).returnTo;
  const returnTo = safeReturnTo(Array.isArray(raw) ? raw[0] : raw);
  return (
    <main id="main" className="mx-auto flex max-w-sm flex-col gap-4 p-8">
      <h1 className="text-2xl font-semibold">Sign in to Spur</h1>
      <form method="post" action="/auth/login" aria-label="Sign in" className="flex flex-col gap-3">
        <input type="hidden" name="returnTo" value={returnTo} />
        <label htmlFor="sign-in-email" className="text-sm font-medium">
          Work email
        </label>
        <Input
          id="sign-in-email"
          name="email"
          type="email"
          autoComplete="username"
          required
          maxLength={320}
        />
        <Button type="submit">Continue</Button>
      </form>
      <p className="text-sm text-fg-muted">
        If your organisation has its own sign-in, you are sent there next.
      </p>
      {/* WP-1004 (Q-1160): the one link to the public landing page; a plain link, not a route. */}
      <p className="text-sm">
        <a href="/welcome/index.html" className="underline">
          What Spur is for
        </a>
      </p>
    </main>
  );
}
