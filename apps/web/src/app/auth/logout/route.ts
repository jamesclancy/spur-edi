import { getIronSession } from 'iron-session';
import { cookies } from 'next/headers';
import { webEnv } from '../../../server/env';
import { client, oidcConfig } from '../../../server/oidc';
import { type SessionData, sessionOptions } from '../../../server/session';

/** Clears the session, then ends the issuer session when it offers an end-session endpoint. */
export async function POST(): Promise<Response> {
  const env = webEnv();
  const session = await getIronSession<SessionData>(await cookies(), sessionOptions());
  session.destroy();
  let target = new URL('/', env.APP_URL).href;
  try {
    const config = await oidcConfig();
    if (config.serverMetadata().end_session_endpoint) {
      target = client.buildEndSessionUrl(config, {
        client_id: env.OIDC_CLIENT_ID,
        post_logout_redirect_uri: target,
      }).href;
    }
  } catch {
    // The issuer is unreachable; the local session is already gone.
  }
  return Response.redirect(target, 303);
}
