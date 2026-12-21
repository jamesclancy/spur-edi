import { z } from 'zod';
import { OIDC_ISSUER_ID, type StackConfig } from '../config.ts';
import type { Probe } from '../runner.ts';
import { fetchJson } from './http.ts';

const discoverySchema = z.object({
  issuer: z.string(),
  jwks_uri: z.string(),
  token_endpoint: z.string(),
});

/** The `spur-local` issuer serves an OIDC discovery document. */
export function oidcProbe(config: StackConfig): Probe {
  const url = `http://${config.host}:${config.ports.oidc}/${OIDC_ISSUER_ID}/.well-known/openid-configuration`;
  return {
    name: 'mock-oauth2-server',
    async check(signal) {
      const doc = discoverySchema.parse(await fetchJson(url, { signal }));
      if (!doc.issuer.endsWith(`/${OIDC_ISSUER_ID}`)) {
        throw new Error(`issuer ${doc.issuer} is not ${OIDC_ISSUER_ID}`);
      }
    },
  };
}
