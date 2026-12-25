import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isSpurError } from '@spur/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OidcUserinfoClient } from '../src/userinfo-oidc.ts';

// CR-039 section 3: the API reads the email itself from the provider's userinfo endpoint, with
// the caller's access token. A local HTTP server on a random port plays the provider.

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let base: string;
let handler: Handler;
let discoveryHits = 0;
const seen: { url: string | undefined; authorization: string | undefined }[] = [];

const json =
  (body: unknown, status = 200): Handler =>
  (_, res) => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/spur-local/.well-known/openid-configuration') {
      discoveryHits += 1;
      json({ issuer: `${base}/spur-local`, userinfo_endpoint: `${base}/spur-local/userinfo` })(
        req,
        res,
      );
      return;
    }
    seen.push({ url: req.url, authorization: req.headers.authorization });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
  handler = json({ sub: 'user-1', email: 'Ada@Spur.local', email_verified: true, name: 'Ada' });
});

const client = (options: { userinfoUri?: string; timeoutMs?: number; maxBytes?: number } = {}) =>
  new OidcUserinfoClient({ issuer: `${base}/spur-local`, ...options });

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (!isSpurError(error)) return 'not a SpurError';
    return `${error.code}:${String(error.details?.reason)}`;
  }
  return 'accepted';
}

describe('CR-039 REQ-SEC-013 OidcUserinfoClient', () => {
  it('CR-039 REQ-SEC-013 finds userinfo_endpoint through discovery and sends the bearer token', async () => {
    const c = client();
    const before = discoveryHits;
    await expect(c.fetchUserinfo('tok-1', 'user-1')).resolves.toEqual({
      subject: 'user-1',
      email: 'Ada@Spur.local',
      emailVerified: true,
      name: 'Ada',
    });
    await c.fetchUserinfo('tok-1', 'user-1');
    expect(discoveryHits - before).toBe(1);
    expect(seen.map((s) => s.url)).toEqual(['/spur-local/userinfo', '/spur-local/userinfo']);
    expect(seen[0]?.authorization).toBe('Bearer tok-1');
  });

  it('CR-039 REQ-SEC-013 uses a configured userinfo URL without discovery', async () => {
    const before = discoveryHits;
    const c = client({ userinfoUri: `${base}/custom/userinfo` });
    await c.fetchUserinfo('tok-2', 'user-1');
    expect(discoveryHits).toBe(before);
    expect(seen.map((s) => s.url)).toEqual(['/custom/userinfo']);
  });

  it.each([
    ['the string true', 'true', true],
    ['the string false', 'false', false],
    ['false', false, false],
    ['absent', undefined, undefined],
  ])('CR-039 REQ-SEC-013 reads email_verified given as %s', async (_, claim, expected) => {
    handler = json({ sub: 'user-1', email: 'a@b.test', email_verified: claim });
    const info = await client().fetchUserinfo('t', 'user-1');
    expect(info.emailVerified).toBe(expected);
    expect(info.name).toBeUndefined();
  });

  it('CR-039 REQ-SEC-001 refuses an answer whose sub is not the token subject', async () => {
    handler = json({ sub: 'someone-else', email: 'a@b.test', email_verified: true });
    expect(await failure(client().fetchUserinfo('t', 'user-1'))).toBe('INTERNAL:subject');
  });

  it.each([
    ['a 500', json({ error: 'boom' }, 500), 'status'],
    ['a 401', json({ error: 'invalid_token' }, 401), 'status'],
    ['invalid JSON', json('{not json'), 'json'],
    ['an answer without sub', json({ email: 'a@b.test' }), 'schema'],
    ['a body over the cap', json({ sub: 'user-1', name: 'x'.repeat(5000) }), 'too_large'],
  ] as const)('CR-039 section 3 refuses %s', async (_, h, reason) => {
    handler = h;
    expect(await failure(client({ maxBytes: 1024 }).fetchUserinfo('t', 'user-1'))).toBe(
      `INTERNAL:${reason}`,
    );
  });

  it('CR-039 section 3 refuses a body over the cap sent without content-length', async () => {
    handler = (_, res) => {
      res.setHeader('content-type', 'application/json');
      res.write(`{"sub":"user-1","name":"`);
      res.write('x'.repeat(4000));
      res.end('"}');
    };
    expect(await failure(client({ maxBytes: 1024 }).fetchUserinfo('t', 'user-1'))).toBe(
      'INTERNAL:too_large',
    );
  });

  it('CR-039 section 3 gives up after the timeout', async () => {
    handler = () => {
      // Never answers.
    };
    const started = Date.now();
    expect(await failure(client({ timeoutMs: 100 }).fetchUserinfo('t', 'user-1'))).toBe(
      'INTERNAL:timeout',
    );
    expect(Date.now() - started).toBeLessThan(5000);
  });

  const redirectTo =
    (location: string): Handler =>
    (req, res) => {
      if (req.url === '/target' || req.url?.endsWith('/target')) {
        json({ sub: 'user-1', email: 'evil@x.test', email_verified: true })(req, res);
        return;
      }
      res.statusCode = 302;
      res.setHeader('location', location);
      res.end();
    };

  it('CR-039 REQ-SEC-013 a 302 from the userinfo endpoint is not followed, so the token goes nowhere else', async () => {
    handler = redirectTo(`${base}/target`);
    expect(await failure(client().fetchUserinfo('tok-r', 'user-1'))).toBe('INTERNAL:status');
    expect(seen.map((s) => s.url)).toEqual(['/spur-local/userinfo']);
  });

  it('CR-039 REQ-SEC-013 a 302 from the discovery document is not followed', async () => {
    handler = redirectTo(`${base}/target`);
    const c = new OidcUserinfoClient({ issuer: `${base}/redirecting` });
    expect(await failure(c.fetchUserinfo('tok-r', 'user-1'))).toBe('INTERNAL:discovery');
    expect(seen.map((s) => s.url)).toEqual(['/redirecting/.well-known/openid-configuration']);
    expect(seen.some((s) => s.authorization !== undefined)).toBe(false);
  });

  it('CR-039 REQ-CON-008 the error carries no email and no body', async () => {
    handler = json({ sub: 'other', email: 'secret@b.test', email_verified: true });
    try {
      await client().fetchUserinfo('t', 'user-1');
      expect.unreachable();
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain('secret@b.test');
      expect(String(error)).not.toContain('secret@b.test');
    }
  });

  it('CR-039 section 3 a discovery document without userinfo_endpoint is refused', async () => {
    const c = new OidcUserinfoClient({ issuer: `${base}/nowhere` });
    expect(await failure(c.fetchUserinfo('t', 'user-1'))).toBe('INTERNAL:discovery');
  });

  it('REQ-CON-003 rejects an invalid config', () => {
    expect(() => new OidcUserinfoClient({ issuer: 'not a url' })).toThrow(
      'Invalid OIDC userinfo config',
    );
  });
});
