import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isSpurError } from '@spur/domain';
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWK,
  type JWTPayload,
  SignJWT,
} from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OidcTokenVerifier } from '../src/token-oidc.ts';

const ISSUER = 'http://issuer.test/spur-local';
const AUDIENCE = 'spur-api';
const NOW = new Date('2026-12-21T09:00:00Z');
const clock = { now: () => NOW };
const seconds = (d: Date) => Math.floor(d.getTime() / 1000);

const good = await generateKeyPair('RS256');
const other = await generateKeyPair('RS256');
const jwk: JWK = { ...(await exportJWK(good.publicKey)), kid: 'k1', alg: 'RS256' };
const keys = createLocalJWKSet({ keys: [jwk] });

async function token(claims: JWTPayload = {}, key = good.privateKey) {
  const defaults = { sub: 'user-1', email: 'ada@spur.local', name: 'Ada', iss: ISSUER };
  const times = { iat: seconds(NOW) - 60, exp: seconds(NOW) + 3600 };
  return new SignJWT({ ...defaults, ...times, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .sign(key);
}

const verifier = new OidcTokenVerifier({ issuer: ISSUER, audience: AUDIENCE, keys, clock });

async function rejection(bearer: string, v = verifier) {
  try {
    await v.verifyIdentity(bearer);
  } catch (error) {
    return isSpurError(error) ? error.code : 'not a SpurError';
  }
  return 'accepted';
}

describe('REQ-API-003 REQ-SEC-002 OidcTokenVerifier', () => {
  it('REQ-SEC-002 accepts a valid token and returns the identity', async () => {
    await expect(verifier.verifyIdentity(await token({ aud: AUDIENCE }))).resolves.toEqual({
      subject: 'user-1',
      email: 'ada@spur.local',
      name: 'Ada',
      mfa: false,
    });
  });

  it('REQ-SEC-002 accepts a Cognito access token with client_id and token_use access', async () => {
    const bearer = await token({ client_id: AUDIENCE, token_use: 'access', email: undefined });
    await expect(verifier.verifyIdentity(bearer)).resolves.toEqual({
      subject: 'user-1',
      name: 'Ada',
      mfa: false,
      clientId: AUDIENCE,
    });
  });

  it('WP-839 CR-094 the OAuth client comes from client_id, or azp without one, of a verified token', async () => {
    const read = async (claims: JWTPayload) =>
      (await verifier.verifyIdentity(await token({ aud: AUDIENCE, ...claims }))).clientId;
    expect(await read({ client_id: 'spur-mcp' })).toBe('spur-mcp');
    expect(await read({ azp: 'spur-mcp' })).toBe('spur-mcp');
    expect(await read({ client_id: 'spur-web', azp: 'spur-mcp' })).toBe('spur-web');
    expect(await read({})).toBeUndefined();
    // A claim that is not a string is a malformed token, never a client.
    expect(await rejection(await token({ aud: AUDIENCE, azp: ['spur-mcp'] }))).toBe('NOT_FOUND');
  });

  describe('WP-819 Q-1059 REQ-MCP-002 MCP app client ids as audiences', () => {
    const MCP = 'spur-mcp-client';
    const withMcp = new OidcTokenVerifier({
      issuer: ISSUER,
      audience: AUDIENCE,
      mcpClientIds: [MCP],
      keys,
      clock,
    });
    const cognito = (claims: JWTPayload) => token({ token_use: 'access', ...claims });

    it('WP-819 Q-1059 accepts a token with a listed client_id and no aud', async () => {
      const identity = await withMcp.verifyIdentity(await cognito({ client_id: MCP }));
      expect(identity).toMatchObject({ subject: 'user-1', clientId: MCP });
      // A listed id in `aud` is accepted too.
      await expect(withMcp.verifyIdentity(await token({ aud: MCP }))).resolves.toMatchObject({
        subject: 'user-1',
      });
    });

    it('WP-819 Q-1059 CR-094 a token accepted through an MCP id in aud reports that client, whatever client_id or azp say', async () => {
      const client = async (claims: JWTPayload) =>
        (await withMcp.verifyIdentity(await token(claims))).clientId;
      expect(await client({ aud: MCP, client_id: 'spur-web' })).toBe(MCP);
      expect(await client({ aud: [MCP] })).toBe(MCP);
      expect(await client({ aud: [AUDIENCE, MCP], azp: 'spur-web' })).toBe(MCP);
      // A console token keeps its own client.
      expect(await client({ aud: AUDIENCE, client_id: 'spur-web' })).toBe('spur-web');
    });

    it('WP-819 Q-1059 refuses an unlisted client_id, and an aud naming neither', async () => {
      expect(await rejection(await cognito({ client_id: 'spur-other' }), withMcp)).toBe(
        'NOT_FOUND',
      );
      expect(await rejection(await token({ aud: 'spur-other', client_id: MCP }), withMcp)).toBe(
        'NOT_FOUND',
      );
    });

    it('WP-819 Q-1059 with no MCP client ids configured, an MCP client token is refused', async () => {
      expect(await rejection(await cognito({ client_id: MCP }))).toBe('NOT_FOUND');
      const empty = new OidcTokenVerifier({
        issuer: ISSUER,
        audience: AUDIENCE,
        mcpClientIds: [],
        keys,
        clock,
      });
      expect(await rejection(await cognito({ client_id: MCP }), empty)).toBe('NOT_FOUND');
    });

    it('WP-819 Q-1059 console tokens are unaffected', async () => {
      await expect(withMcp.verifyIdentity(await token({ aud: AUDIENCE }))).resolves.toMatchObject({
        subject: 'user-1',
      });
      await expect(
        withMcp.verifyIdentity(await cognito({ client_id: AUDIENCE })),
      ).resolves.toMatchObject({ clientId: AUDIENCE });
    });

    it('WP-819 Q-1059 an ID token of the MCP client is refused', async () => {
      expect(await rejection(await token({ client_id: MCP, token_use: 'id' }), withMcp)).toBe(
        'NOT_FOUND',
      );
      expect(await rejection(await token({ aud: MCP, token_use: 'id' }), withMcp)).toBe(
        'NOT_FOUND',
      );
    });

    it('WP-819 Q-1059 the issuer and signature checks still apply', async () => {
      expect(
        await rejection(await cognito({ client_id: MCP, iss: 'http://evil.test' }), withMcp),
      ).toBe('NOT_FOUND');
      expect(await rejection(await cognito({ client_id: MCP }), withMcp)).toBe('accepted');
      expect(
        await rejection(
          await token({ client_id: MCP, token_use: 'access' }, other.privateKey),
          withMcp,
        ),
      ).toBe('NOT_FOUND');
    });
  });

  it.each([
    [true, true],
    ['true', true],
    [false, false],
    ['false', false],
  ] as const)('CR-039 REQ-SEC-013 reads email_verified %j as %j', async (claim, expected) => {
    const bearer = await token({ aud: AUDIENCE, email_verified: claim });
    await expect(verifier.verifyIdentity(bearer)).resolves.toEqual({
      subject: 'user-1',
      email: 'ada@spur.local',
      emailVerified: expected,
      name: 'Ada',
      mfa: false,
    });
  });

  it('CR-039 REQ-SEC-013 an email_verified that is neither a boolean nor true or false reads as not verified', async () => {
    const bearer = await token({ aud: AUDIENCE, email_verified: 'yes' });
    const identity = await verifier.verifyIdentity(bearer);
    expect(identity.emailVerified).toBe(false);
  });

  it.each([
    ['expired', () => token({ aud: AUDIENCE, exp: seconds(NOW) - 1 })],
    ['not yet valid', () => token({ aud: AUDIENCE, nbf: seconds(NOW) + 600 })],
    ['wrongly signed', () => token({ aud: AUDIENCE }, other.privateKey)],
    ['wrong audience', () => token({ aud: 'someone-else' })],
    ['no audience', () => token({})],
    ['wrong client_id', () => token({ client_id: 'someone-else' })],
    ['an ID token', () => token({ aud: AUDIENCE, token_use: 'id' })],
    ['wrong issuer', () => token({ aud: AUDIENCE, iss: 'http://evil.test' })],
    ['malformed', async () => 'not.a.jwt'],
    ['empty', async () => ''],
  ])('REQ-API-003 rejects a token that is %s', async (_, make) => {
    // SPEC-Q-022: NOT_FOUND until the catalogue has an authentication code.
    expect(await rejection(await make())).toBe('NOT_FOUND');
  });

  it.each([
    [['mfa'], true],
    [['pwd', 'otp'], true],
    [['hwk'], true],
    [['pwd'], false],
    [['MFA'], false],
    [[], false],
    ['mfa', false],
    [[1], false],
    [{ mfa: true }, false],
  ] as const)('WP-711 CR-041 RFC 8176 an amr of %j reads as mfa %j', async (amr, mfa) => {
    const identity = await verifier.verifyIdentity(await token({ aud: AUDIENCE, amr }));
    expect(identity.mfa).toBe(mfa);
  });

  it('WP-711 CR-041 a token without amr is no MFA', async () => {
    expect((await verifier.verifyIdentity(await token({ aud: AUDIENCE }))).mfa).toBe(false);
  });

  it('WP-711 Q-947 the Cognito trigger claim spur_amr counts as amr does', async () => {
    const cognito = { client_id: AUDIENCE, token_use: 'access' };
    const read = async (claims: JWTPayload) =>
      (await verifier.verifyIdentity(await token({ ...cognito, ...claims }))).mfa;
    expect(await read({ spur_amr: ['mfa'] })).toBe(true);
    expect(await read({ spur_amr: ['pwd'] })).toBe(false);
    expect(await read({ spur_amr: true })).toBe(false);
    expect(await read({ spur_mfa: true })).toBe(false);
  });

  describe('WP-810 AC1 AC3 the provider claim', () => {
    const TENANT_IDP = 'spur-aaaaaaaaaaaaaaaaaaaaaaaaab';
    const read = async (claims: JWTPayload) =>
      (await verifier.verifyIdentity(await token({ aud: AUDIENCE, ...claims }))).identityProvider;

    it('WP-810 AC1 the trigger claim spur_idp names the provider', async () => {
      expect(await read({ spur_idp: TENANT_IDP })).toBe(TENANT_IDP);
      expect(await read({ spur_idp: TENANT_IDP, username: `${TENANT_IDP}_ada` })).toBe(TENANT_IDP);
    });

    it('WP-810 AC3 no claim, or a platform provider, reads as given', async () => {
      expect(await read({})).toBeUndefined();
      expect(await read({ spur_idp: 'ExampleIdP', username: 'ExampleIdP_ada' })).toBe('ExampleIdP');
      expect(await read({ username: '6f1c0d3e-native' })).toBeUndefined();
    });

    it.each([
      ['a claim that is not a string', { spur_idp: ['x'] }],
      ['an empty claim', { spur_idp: '' }],
      ['a tenant user name without the claim', { username: `${TENANT_IDP}_ada` }],
      [
        'a tenant user name with another provider',
        { username: `${TENANT_IDP}_ada`, spur_idp: 'Okta' },
      ],
      [
        'a tenant user name with another tenant provider claim',
        { username: `${TENANT_IDP}_ada`, spur_idp: 'spur-bbbbbbbbbbbbbbbbbbbbbbbbbb' },
      ],
    ])('WP-810 AC1 REQ-SEC-016 refuses %s (fail closed)', async (_, claims) => {
      expect(await rejection(await token({ aud: AUDIENCE, ...claims }))).toBe('NOT_FOUND');
    });
  });

  it('REQ-SEC-002 rejects an HS256 token even when it names a known kid', async () => {
    const secret = new TextEncoder().encode('a-shared-secret-of-enough-length!');
    const bearer = await new SignJWT({ sub: 'x', aud: AUDIENCE })
      .setProtectedHeader({ alg: 'HS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setExpirationTime(seconds(NOW) + 60)
      .sign(secret);
    expect(await rejection(bearer)).toBe('NOT_FOUND');
  });

  it('REQ-CON-003 rejects an invalid config', () => {
    expect(() => new OidcTokenVerifier({ issuer: 'not a url', audience: AUDIENCE })).toThrow(
      'Invalid OIDC verifier config',
    );
  });
});

describe('REQ-SEC-002 discovery and JWKS over HTTP (local server, random port)', () => {
  let server: Server;
  let issuer: string;
  let jwksHits = 0;
  let movedHits = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/spur-local/.well-known/openid-configuration') {
        res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }));
      } else if (req.url === '/redirecting/.well-known/openid-configuration') {
        res.statusCode = 302;
        res.setHeader('location', '/moved/.well-known/openid-configuration');
        res.end('{}');
      } else if (req.url === '/moved/.well-known/openid-configuration') {
        movedHits += 1;
        res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }));
      } else if (req.url === '/spur-local/jwks') {
        jwksHits += 1;
        res.end(JSON.stringify({ keys: [jwk] }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/spur-local`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('REQ-SEC-002 finds the JWKS through discovery and caches it', async () => {
    const remote = new OidcTokenVerifier({ issuer, audience: AUDIENCE, clock });
    const sign = () =>
      new SignJWT({ sub: 'user-2', aud: AUDIENCE })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(issuer)
        .setExpirationTime(seconds(NOW) + 60)
        .sign(good.privateKey);
    await expect(remote.verifyIdentity(await sign())).resolves.toEqual({
      subject: 'user-2',
      mfa: false,
    });
    await expect(remote.verifyIdentity(await sign())).resolves.toEqual({
      subject: 'user-2',
      mfa: false,
    });
    expect(jwksHits).toBe(1);
  });

  it('REQ-SEC-002 a discovery failure is INTERNAL, not an authentication failure', async () => {
    const broken = new OidcTokenVerifier({
      issuer: `${issuer}/missing`,
      audience: AUDIENCE,
      clock,
    });
    expect(await rejection(await token({ aud: AUDIENCE }), broken)).toBe('INTERNAL');
  });

  it('WP-722 REQ-SEC-002 a discovery error status is logged as its number only', async () => {
    const broken = new OidcTokenVerifier({
      issuer: `${issuer}/missing`,
      audience: AUDIENCE,
      clock,
    });
    let caught: unknown;
    try {
      await broken.verifyIdentity(await token({ aud: AUDIENCE }));
    } catch (error) {
      caught = error;
    }
    expect(isSpurError(caught) && caught.details).toEqual({ reason: 'status', status: 404 });
  });

  it('WP-722 AC2 REQ-SEC-002 a discovery URL that redirects is refused and not followed', async () => {
    const redirecting = new OidcTokenVerifier({
      issuer: issuer.replace(/\/spur-local$/, '/redirecting'),
      audience: AUDIENCE,
      clock,
    });
    let caught: unknown;
    try {
      await redirecting.verifyIdentity(await token({ aud: AUDIENCE }));
    } catch (error) {
      caught = error;
    }
    expect(isSpurError(caught) && caught.code).toBe('INTERNAL');
    expect(isSpurError(caught) && caught.details).toEqual({ reason: 'redirect' });
    expect(movedHits).toBe(0);
  });
});
