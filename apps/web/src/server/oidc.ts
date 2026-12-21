import * as client from 'openid-client';
import { webEnv } from './env';

let config: Promise<client.Configuration> | undefined;

/** Generic OIDC discovery by issuer (ADR-010): mock-oauth2-server locally, Cognito in AWS. */
export function oidcConfig(): Promise<client.Configuration> {
  const env = webEnv();
  config ??= client
    .discovery(
      new URL(env.OIDC_ISSUER),
      env.OIDC_CLIENT_ID,
      undefined,
      env.OIDC_CLIENT_SECRET ? client.ClientSecretPost(env.OIDC_CLIENT_SECRET) : client.None(),
      // The local issuer is plain HTTP; any https issuer keeps the library's HTTPS-only default.
      env.OIDC_ISSUER.startsWith('http://')
        ? { execute: [client.allowInsecureRequests] }
        : undefined,
    )
    .catch((error: unknown) => {
      config = undefined;
      throw error;
    });
  return config;
}

export async function refreshTokens(refreshToken: string) {
  return client.refreshTokenGrant(await oidcConfig(), refreshToken);
}

export { client };
