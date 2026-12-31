import { getIronSession } from 'iron-session';
import { cookies } from 'next/headers';
import { safeReturnTo } from '../../../lib/return-to';
import { systemClock } from '../../../server/clock';
import { webEnv } from '../../../server/env';
import { client, oidcConfig } from '../../../server/oidc';
import {
  type LoginTransaction,
  loginOptions,
  type SessionData,
  sessionFromTokens,
  sessionOptions,
} from '../../../server/session';

/** Completes sign-in: checks state, nonce and the PKCE verifier, then stores the tokens. */
export async function GET(request: Request): Promise<Response> {
  const env = webEnv();
  const jar = await cookies();
  const login = await getIronSession<LoginTransaction>(jar, loginOptions());
  const { codeVerifier, state, nonce, returnTo = '/' } = login;
  login.destroy();
  if (!codeVerifier || !state || !nonce) {
    return new Response('Sign-in expired. Start again from the console.', { status: 400 });
  }
  // Rebuild the URL on the configured redirect URL, so a proxy in front of Next.js cannot change it.
  const current = new URL(env.redirectUrl);
  current.search = new URL(request.url).search;
  try {
    const tokens = await client.authorizationCodeGrant(await oidcConfig(), current, {
      pkceCodeVerifier: codeVerifier,
      expectedState: state,
      expectedNonce: nonce,
      idTokenExpected: true,
    });
    const session = await getIronSession<SessionData>(jar, sessionOptions());
    Object.assign(session, sessionFromTokens(tokens, systemClock));
    await session.save();
  } catch {
    return new Response('Sign-in failed. Start again from the console.', { status: 400 });
  }
  // WP-810: checked again here, so a stored value that is not same-origin never redirects away.
  return Response.redirect(new URL(safeReturnTo(returnTo), env.APP_URL).href, 302);
}
