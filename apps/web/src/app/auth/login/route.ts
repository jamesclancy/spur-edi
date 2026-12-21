import { getIronSession } from 'iron-session';
import { cookies } from 'next/headers';
import { safeReturnTo } from '../../../lib/return-to';
import { webEnv } from '../../../server/env';
import { client, oidcConfig } from '../../../server/oidc';
import { type LoginTransaction, loginOptions } from '../../../server/session';

/** Starts OIDC authorization code with PKCE, state and nonce (REQ-WEB-002). */
export async function GET(request: Request): Promise<Response> {
  const env = webEnv();
  const login = await getIronSession<LoginTransaction>(await cookies(), loginOptions());
  login.codeVerifier = client.randomPKCECodeVerifier();
  login.state = client.randomState();
  login.nonce = client.randomNonce();
  login.returnTo = safeReturnTo(new URL(request.url).searchParams.get('returnTo'));
  await login.save();
  const url = client.buildAuthorizationUrl(await oidcConfig(), {
    redirect_uri: env.redirectUrl,
    scope: env.OIDC_SCOPE,
    code_challenge: await client.calculatePKCECodeChallenge(login.codeVerifier),
    code_challenge_method: 'S256',
    state: login.state,
    nonce: login.nonce,
  });
  return Response.redirect(url.href, 302);
}
