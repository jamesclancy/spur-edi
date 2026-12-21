import { sealData, unsealData } from 'iron-session';
import { type NextRequest, NextResponse } from 'next/server';
import { systemClock } from './server/clock';
import { webEnv } from './server/env';
import { refreshTokens } from './server/oidc';
import { ensureFresh, isSignedIn, type SessionData, sessionOptions } from './server/session';

/**
 * Route protection (REQ-WEB-002). Unauthenticated requests go to sign-in with a return URL.
 * A token near expiry is refreshed here, the only place before rendering that may set cookies,
 * and the new cookie is passed on to the same request so server components use the new token.
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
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
  if (!fresh.refreshed) return NextResponse.next();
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
        new URL(`/auth/login?returnTo=${encodeURIComponent(pathname + search)}`, request.url),
      );
  response.cookies.delete(cookieName);
  return response;
}

// Public paths (auth routes, static assets) are outside the matcher.
export const config = { matcher: ['/', '/t/:path*', '/api/graphql'] };
