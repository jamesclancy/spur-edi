import { safeReturnTo } from '../../../lib/return-to';
import { signInOptionsFor, startSignIn } from '../../../server/sign-in';

/** The platform sign-in: OIDC authorization code with PKCE, state and nonce (REQ-WEB-002). */
export async function GET(request: Request): Promise<Response> {
  const url = await startSignIn(safeReturnTo(new URL(request.url).searchParams.get('returnTo')));
  return Response.redirect(url.href, 302);
}

/**
 * The sign-in page's email step (WP-810 AC4, REQ-SEC-016): an email of a verified domain whose
 * provider is on goes to that provider, every other one to the platform sign-in. Both answers
 * are the same 303 to the authorization endpoint, so the page says nothing about which domains
 * exist; the email is never stored or logged.
 */
export async function POST(request: Request): Promise<Response> {
  const form = await request.formData().catch(() => new FormData());
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
  };
  const provider = await signInOptionsFor(field('email'));
  const url = await startSignIn(safeReturnTo(field('returnTo')), provider);
  return new Response(null, { status: 303, headers: { location: url.href } });
}
