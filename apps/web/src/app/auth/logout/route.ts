import { getIronSession } from 'iron-session';
import { cookies } from 'next/headers';
import { type WebEnv, webEnv } from '../../../server/env';
import { client, oidcConfig } from '../../../server/oidc';
import { type SessionData, sessionOptions } from '../../../server/session';

/** How long sign-out waits for the hosted domain to revoke the refresh token. */
const REVOKE_TIMEOUT_MS = 3000;

/**
 * WP-603b: revokes the refresh token at the Cognito hosted domain (token revocation is on for
 * the app client). Best effort: a failure never keeps the user signed in, and nothing is logged.
 */
async function revokeAtHostedDomain(env: WebEnv, refreshToken: string): Promise<void> {
  if (env.OIDC_HOSTED_DOMAIN === undefined || env.OIDC_CLIENT_SECRET === undefined) return;
  const basic = Buffer.from(`${env.OIDC_CLIENT_ID}:${env.OIDC_CLIENT_SECRET}`).toString('base64');
  try {
    await fetch(`${env.OIDC_HOSTED_DOMAIN}/oauth2/revoke`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token: refreshToken }).toString(),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
  } catch {
    // The session is cleared anyway; the token expires on its own.
  }
}

/**
 * Clears the session, then ends the issuer session: at its end-session endpoint when discovery
 * offers one, else at the Cognito hosted domain's `/logout` (WP-603b), whose `logout_uri` is the
 * console's root, the logout URL registered on the app client.
 */
export async function POST(): Promise<Response> {
  const env = webEnv();
  const session = await getIronSession<SessionData>(await cookies(), sessionOptions());
  const refreshToken = session.refreshToken;
  session.destroy();
  if (refreshToken !== undefined) await revokeAtHostedDomain(env, refreshToken);
  const root = new URL('/', env.APP_URL).href;
  let target =
    env.OIDC_HOSTED_DOMAIN === undefined
      ? root
      : `${env.OIDC_HOSTED_DOMAIN}/logout?${new URLSearchParams({
          client_id: env.OIDC_CLIENT_ID,
          logout_uri: root,
        })}`;
  try {
    const config = await oidcConfig();
    if (config.serverMetadata().end_session_endpoint) {
      target = client.buildEndSessionUrl(config, {
        client_id: env.OIDC_CLIENT_ID,
        post_logout_redirect_uri: root,
      }).href;
    }
  } catch {
    // The issuer is unreachable; the local session is already gone.
  }
  return Response.redirect(target, 303);
}
