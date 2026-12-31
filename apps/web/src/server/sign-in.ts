import { getIronSession } from 'iron-session';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { PERSISTED, readResponse, requestBody } from '../lib/graphql';
import { SignInOptionsQuery } from '../lib/sign-in';
import { webEnv } from './env';
import { client, oidcConfig } from './oidc';
import { consoleMarkerHeaders } from './secrets';
import { type LoginTransaction, loginOptions } from './session';

/** A tenant provider's name as Spur generates it (CR-091, Q-1067); nothing else is a hint. */
const providerName = z.string().regex(/^spur-[a-z2-7]{26}$/);
/** An email as the sign-in form may send it (RFC 5321 limit); longer input is not looked up. */
const email = z.string().trim().min(3).max(320);

/**
 * WP-810 AC4: the provider the API offers for `address`, or null. Null too when the API refuses
 * (rate limited, Q-1065) or cannot be reached: the user then gets the platform sign-in, which
 * binds nothing. Sent without credentials; never logs the address.
 */
export async function signInOptionsFor(
  address: string,
  persisted = PERSISTED,
): Promise<string | null> {
  const parsed = email.safeParse(address);
  if (!parsed.success) return null;
  try {
    const response = await fetch(webEnv().SPUR_API_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...consoleMarkerHeaders() },
      body: JSON.stringify(requestBody(SignInOptionsQuery, { email: parsed.data }, persisted)),
      cache: 'no-store',
    });
    const data = await readResponse<{ signInOptions?: unknown }>(response);
    const name = providerName.safeParse(data.signInOptions);
    return name.success ? name.data : null;
  } catch {
    return null;
  }
}

/**
 * Starts OIDC authorization code with PKCE, state and nonce (REQ-WEB-002) and returns the
 * authorization URL. With `identityProvider`, Cognito goes straight to that provider.
 */
export async function startSignIn(
  returnTo: string,
  identityProvider: string | null = null,
): Promise<URL> {
  const env = webEnv();
  const login = await getIronSession<LoginTransaction>(await cookies(), loginOptions());
  login.codeVerifier = client.randomPKCECodeVerifier();
  login.state = client.randomState();
  login.nonce = client.randomNonce();
  login.returnTo = returnTo;
  await login.save();
  return client.buildAuthorizationUrl(await oidcConfig(), {
    redirect_uri: env.redirectUrl,
    scope: env.OIDC_SCOPE,
    code_challenge: await client.calculatePKCECodeChallenge(login.codeVerifier),
    code_challenge_method: 'S256',
    state: login.state,
    nonce: login.nonce,
    ...(identityProvider === null ? {} : { identity_provider: identityProvider }),
  });
}
