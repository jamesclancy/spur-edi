import { describe, expect, it } from 'vitest';
import { parseApiEnv } from '../src/config.ts';
import { buildApi } from '../src/wiring.ts';
import { captureLogger, MANIFEST } from './fakes.ts';

// Port 1 on loopback refuses connections, so the database is down without any container.
const DOWN = 'postgres://spur_app:dev-only@127.0.0.1:1/spur';

describe('REQ-ARC-002 REQ-CON-003 API environment', () => {
  it('REQ-CON-003 applies defaults for local development', () => {
    expect(parseApiEnv({ SPUR_DATABASE_URL: DOWN })).toMatchObject({
      SPUR_ENV: 'development',
      SPUR_RUNTIME: 'memory',
      PORT: 4000,
      SPUR_OIDC_AUDIENCE: 'spur-api',
      SPUR_PERSISTED_DOCUMENTS: [],
      SPUR_API_MAX_COST: 10_000,
    });
  });

  it('REQ-API-006 production fails fast without a persisted-document manifest', () => {
    expect(() => parseApiEnv({ SPUR_DATABASE_URL: DOWN, SPUR_ENV: 'production' })).toThrow(
      /SPUR_PERSISTED_DOCUMENTS/,
    );
  });

  it('REQ-API-006 REQ-API-007 manifests are a comma-separated list; the cost limit is configurable', () => {
    expect(
      parseApiEnv({
        SPUR_DATABASE_URL: DOWN,
        SPUR_PERSISTED_DOCUMENTS: 'web.json, cli.json',
        SPUR_API_MAX_COST: '2500',
      }),
    ).toMatchObject({
      SPUR_PERSISTED_DOCUMENTS: ['web.json', 'cli.json'],
      SPUR_API_MAX_COST: 2500,
    });
  });

  it('REQ-CON-003 names the bad variables without echoing their values', () => {
    let message = '';
    try {
      parseApiEnv({ SPUR_DATABASE_URL: 'mysql://secret-pass@x', SPUR_ENV: 'prod' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/SPUR_DATABASE_URL/);
    expect(message).toMatch(/SPUR_ENV/);
    expect(message).not.toContain('secret-pass');
  });

  it('REQ-ARC-002 SPUR_RUNTIME=local fails fast until its adapters land', () => {
    expect(() => buildApi({ SPUR_DATABASE_URL: DOWN, SPUR_RUNTIME: 'local' })).toThrow(
      /missing adapters/,
    );
  });
});

describe('AC12 REQ-API-010 the wired API', () => {
  it('REQ-API-010 /healthz is 200 and /readyz is 503 while Postgres is down', async () => {
    const api = buildApi(
      { SPUR_DATABASE_URL: DOWN, SPUR_ENV: 'production', SPUR_PERSISTED_DOCUMENTS: MANIFEST },
      captureLogger(),
    );
    try {
      expect((await api.yoga.fetch('http://api/healthz')).status).toBe(200);
      expect((await api.yoga.fetch('http://api/readyz')).status).toBe(503);
      const anonymous = await api.yoga.fetch('http://api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // The manifest's `query Me` by hash: production accepts only persisted documents.
        body: JSON.stringify({
          documentId: '5d65108b830679dac3b61263ffaae9675f213652b2cd6782b92bb604308e98d7',
        }),
      });
      expect(anonymous.status).toBe(401);
    } finally {
      await api.close();
    }
  });
});
