import { sealData, unsealData } from 'iron-session';
import { type NextRequest, NextResponse } from 'next/server';
import { systemClock } from './server/clock';
import { webEnv } from './server/env';
import { checkGraphQLRequest } from './server/graphql-request-check';
import { refreshTokens } from './server/oidc';
import { CONSOLE_ORIGIN_HEADER, hasConsoleOrigin, primeWebSecrets } from './server/secrets';
import { contentSecurityPolicy, newNonce, securityHeaders } from './server/security-headers';
import { ensureFresh, isSignedIn, type SessionData, sessionOptions } from './server/session';

/** Paths that need a session; sign-in, login, callback and logout stay public. */
const PROTECTED = /^\/(?:$|t(?:\/|$)|invite\/|api\/graphql$)/;
/**
 * WP-910 (Q-1123): the user guide holds no tenant data, so it is read without signing in. It
 * still gets the security headers below, like every other console response. WP-1004: so does the
 * landing page beside it (`/welcome`, SPEC-Q-1160).
 */
const PUBLIC = /^\/(?:docs|welcome)(?:\/|$)/;
/**
 * WP-805 AC5: the invitation page and the sign-in steps carry the invitation token in their URL
 * (the page path, then `returnTo`); no request from them, or after their redirects, sends it on.
 */
const NO_REFERRER = /^\/(?:invite\/|auth\/|sign-in$)/;
const GRAPHQL = '/api/graphql';
const SIGN_IN = '/sign-in';

/**
 * Every console response gets the browser security headers (R-06). The CSP's script nonce is
 * also set on the request, where Next.js reads it to sign its own inline scripts and the root
 * layout reads `x-nonce` for the theme script.
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  // Q-692: under `aws` the console's secrets are read once per container first.
  await primeWebSecrets();
  // Q-775: under `aws` only CloudFront (and so the console's web ACL) may reach the server; a
  // request sent straight to the function URL is refused. The header goes no further.
  if (!hasConsoleOrigin(request.headers)) return new NextResponse(null, { status: 403 });
  request.headers.delete(CONSOLE_ORIGIN_HEADER);
  const env = webEnv();
  const nonce = newNonce();
  const { pathname } = request.nextUrl;
  const hosted = env.OIDC_HOSTED_DOMAIN === undefined ? [] : [env.OIDC_HOSTED_DOMAIN];
  // WP-810: the sign-in page's email form posts to /auth/login, which redirects to the identity
  // provider's authorization endpoint; form-action covers that redirect, so only this page also
  // names the issuer's origin (Cognito's endpoint is on the hosted domain, already listed).
  const formTargets =
    pathname === SIGN_IN ? [...new Set([...hosted, new URL(env.OIDC_ISSUER).origin])] : hosted;
  // WP-910, WP-1004: the guide and landing pages run no script, so there the policy allows none.
  const policy = contentSecurityPolicy(nonce, env.storageOrigins, formTargets);
  const csp = PUBLIC.test(pathname)
    ? policy.replace(/script-src [^;]*/, "script-src 'none'")
    : policy;
  request.headers.set('content-security-policy', csp);
  request.headers.set('x-nonce', nonce);
  // The GraphQL route's Origin and Content-Type check runs before the session is read or a token
  // refreshed, so a cross-site request can neither probe the session nor cause a refresh (R-06).
  const refused = pathname === GRAPHQL ? checkGraphQLRequest(request.headers, env.appOrigin) : null;
  const response = refused
    ? new NextResponse(refused.body, refused)
    : PROTECTED.test(pathname) && !PUBLIC.test(pathname)
      ? await protect(request)
      : NextResponse.next({ request: { headers: request.headers } });
  for (const [name, value] of securityHeaders(csp, { secure: env.secureCookies })) {
    response.headers.set(name, value);
  }
  if (NO_REFERRER.test(pathname)) response.headers.set('referrer-policy', 'no-referrer');
  return response;
}

/**
 * Route protection (REQ-WEB-002). Unauthenticated requests go to sign-in with a return URL.
 * A token near expiry is refreshed here, the only place before rendering that may set cookies,
 * and the new cookie is passed on to the same request so server components use the new token.
 */
async function protect(request: NextRequest): Promise<NextResponse> {
  const options = sessionOptions();
  const raw = request.cookies.get(options.cookieName)?.value;
  const data: SessionData = raw
    ? await unsealData<SessionData>(raw, { password: options.password, ttl: options.ttl }).catch(
        () => ({}),
      )
    : {};
  const fresh = isSignedIn(data)
    ? await ensureFresh(data, systemClock, webEnv().SPUR_TOKEN_REFRESH_SECONDS, refreshTokens)
    : null;
  if (fresh === null) return signIn(request, options.cookieName);
  if (!fresh.refreshed) return NextResponse.next({ request: { headers: request.headers } });
  const sealed = await sealData(fresh.data, { password: options.password, ttl: options.ttl });
  request.cookies.set(options.cookieName, sealed);
  const response = NextResponse.next({ request: { headers: request.headers } });
  response.cookies.set(options.cookieName, sealed, options.cookieOptions);
  return response;
}

function signIn(request: NextRequest, cookieName: string): NextResponse {
  const { pathname, search } = request.nextUrl;
  const response = pathname.startsWith('/api/')
    ? NextResponse.json(
        { errors: [{ message: 'Not signed in', extensions: { code: 'UNAUTHENTICATED' } }] },
        { status: 401 },
      )
    : NextResponse.redirect(
        // WP-810 AC4: the email-first sign-in page, which picks the provider.
        new URL(`/sign-in?returnTo=${encodeURIComponent(pathname + search)}`, request.url),
      );
  response.cookies.delete(cookieName);
  return response;
}

// Every page and route handler, for the security headers; hashed static assets are left out.
export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'] };
