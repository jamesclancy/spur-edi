import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isSpurError } from '@spur/domain';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OidcTokenVerifier } from '../src/token-oidc.ts';
import { OidcUserinfoClient } from '../src/userinfo-oidc.ts';

// WP-535 AC6: under SPUR_RUNTIME=aws the issuer is https (apps/api config). An https issuer whose
// discovery document names an http `jwks_uri` or `userinfo_endpoint` is refused before anything is
// sent there, so no bearer token or key request crosses the network in clear text (REQ-SEC-004,
// REQ-SEC-013). A local HTTP server on a random port plays the provider; `https://idp.test` is
// routed to it by a fetch wrapper, so the adapters see an https issuer.

const HTTPS_BASE = 'https://idp.test';
const ISSUER = `${HTTPS_BASE}/spur`;
const AUDIENCE = 'spur-api';
const NOW = new Date('2026-12-25T09:00:00Z');
const clock = { now: () => NOW };

const pair = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };

let server: Server;
let httpBase: string;
/** Where the discovery document points: `https` (via the wrapper) or plain `http`. */
let endpointScheme: 'https' | 'http' = 'https';
const seen: { url: string | undefined; authorization: string | undefined }[] = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    const base = endpointScheme === 'https' ? ISSUER : `${httpBase}/spur`;
    if (req.url === '/spur/.well-known/openid-configuration') {
      res.end(
        JSON.stringify({
          issuer: ISSUER,
          jwks_uri: `${base}/jwks`,
          userinfo_endpoint: `${base}/userinfo`,
        }),
      );
    } else if (req.url === '/spur/jwks') {
      res.end(JSON.stringify({ keys: [jwk] }));
    } else if (req.url === '/spur/userinfo') {
      res.end(JSON.stringify({ sub: 'user-1', email: 'ada@spur.local', email_verified: true }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  httpBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
);
beforeEach(() => {
  seen.length = 0;
  endpointScheme = 'https';
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const routed = url.startsWith(HTTPS_BASE) ? httpBase + url.slice(HTTPS_BASE.length) : url;
    return realFetch(input instanceof Request ? new Request(routed, input) : routed, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const bearer = () =>
  new SignJWT({ sub: 'user-1', aud: AUDIENCE })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setExpirationTime(Math.floor(NOW.getTime() / 1000) + 60)
    .sign(pair.privateKey);

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return isSpurError(error) ? `${error.code}:${String(error.details?.reason ?? '')}` : 'other';
  }
  return 'accepted';
}

const paths = () => seen.map((s) => s.url);

describe('WP-535 REQ-SEC-004 an https issuer never hands out an http endpoint', () => {
  it('REQ-SEC-004 REQ-SEC-013 an https discovered userinfo_endpoint is called with the token', async () => {
    const client = new OidcUserinfoClient({ issuer: ISSUER });
    await expect(client.fetchUserinfo('tok-1', 'user-1')).resolves.toMatchObject({
      subject: 'user-1',
    });
    expect(paths()).toEqual(['/spur/.well-known/openid-configuration', '/spur/userinfo']);
    expect(seen[1]?.authorization).toBe('Bearer tok-1');
  });

  it('REQ-SEC-004 REQ-SEC-013 an http userinfo_endpoint is refused and no token is sent', async () => {
    endpointScheme = 'http';
    const client = new OidcUserinfoClient({ issuer: ISSUER });
    expect(await failure(client.fetchUserinfo('tok-1', 'user-1'))).toBe('INTERNAL:discovery');
    expect(paths()).toEqual(['/spur/.well-known/openid-configuration']);
    expect(seen.some((s) => s.authorization !== undefined)).toBe(false);
  });

  it('REQ-SEC-004 an https discovered jwks_uri verifies the token', async () => {
    const verifier = new OidcTokenVerifier({ issuer: ISSUER, audience: AUDIENCE, clock });
    await expect(verifier.verifyIdentity(await bearer())).resolves.toEqual({
      subject: 'user-1',
      mfa: false,
    });
    expect(paths()).toEqual(['/spur/.well-known/openid-configuration', '/spur/jwks']);
  });

  it('REQ-SEC-004 an http jwks_uri is refused with INTERNAL and never fetched', async () => {
    endpointScheme = 'http';
    const verifier = new OidcTokenVerifier({ issuer: ISSUER, audience: AUDIENCE, clock });
    expect(await failure(verifier.verifyIdentity(await bearer()))).toBe(
      'INTERNAL:jwks_uri_not_https',
    );
    expect(paths()).toEqual(['/spur/.well-known/openid-configuration']);
  });

  it('REQ-SEC-004 a configured http endpoint beside an https issuer is a config error', () => {
    for (const make of [
      () => new OidcUserinfoClient({ issuer: ISSUER, userinfoUri: `${httpBase}/spur/userinfo` }),
      () => new OidcTokenVerifier({ issuer: ISSUER, audience: AUDIENCE, jwksUri: `${httpBase}/j` }),
    ]) {
      let code = 'accepted';
      try {
        make();
      } catch (error) {
        code = isSpurError(error) ? error.code : 'other';
        expect(String(error)).not.toContain(httpBase);
        expect(JSON.stringify(error)).not.toContain(httpBase);
      }
      expect(code).toBe('CONFIG_INVALID');
    }
  });

  it('WP-532 AC10 an http issuer (local mock-oauth2-server) keeps its http endpoints', async () => {
    const client = new OidcUserinfoClient({ issuer: `${httpBase}/spur` });
    endpointScheme = 'http';
    await expect(client.fetchUserinfo('tok-2', 'user-1')).resolves.toMatchObject({
      subject: 'user-1',
    });
    expect(paths()).toEqual(['/spur/.well-known/openid-configuration', '/spur/userinfo']);
  });
});
