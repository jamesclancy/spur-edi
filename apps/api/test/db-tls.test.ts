import { createAdapters } from '@spur/adapters-local';
import * as db from '@spur/db';
import { SpurError } from '@spur/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApi } from '../src/wiring.ts';
import { captureLogger } from './fakes.ts';

// WP-533 (R-08): under `aws` the API reaches Postgres over verified TLS only.

vi.mock('@spur/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@spur/db')>();
  return { ...actual, createDbClient: vi.fn(actual.createDbClient) };
});

// Port 1 on loopback refuses connections; nothing here connects.
const URL_BASE = 'postgres://spur_app:tls-test-pw@127.0.0.1:1/spur';
const created = () => vi.mocked(db.createDbClient).mock.calls.map(([config]) => config);

afterEach(() => {
  vi.mocked(db.createDbClient).mockClear();
});

/** buildApi with memory adapters, so only the database config depends on the runtime. */
function build(runtime: 'aws' | 'local' | 'memory', url: string) {
  return buildApi(
    // WP-535: under aws the OIDC issuer must be https.
    {
      SPUR_DATABASE_URL: url,
      SPUR_RUNTIME: runtime,
      SPUR_OIDC_ISSUER: 'https://idp.example/pool',
      // WP-604b: the aws channel clients name the region and the payload bucket.
      SPUR_AWS_REGION: 'eu-west-1',
      SPUR_S3_BUCKET: 'spur-test-payloads',
    },
    captureLogger(),
    createAdapters('memory', {}),
  );
}

describe('WP-533 AC6 AC7 database TLS', () => {
  it('R-08 REQ-SEC-004 under aws buildApi passes ssl: true to the database client', async () => {
    const api = build('aws', URL_BASE);
    try {
      expect(created()).toEqual([
        { connectionString: URL_BASE, ssl: true, applicationName: 'spur-api' },
      ]);
    } finally {
      await api.close();
    }
  });

  it.each(['sslmode=disable', 'sslmode=allow', 'sslmode=prefer', 'ssl=false', 'ssl='])(
    'R-08 REQ-SEC-004 under aws a URL with %s stops start-up with CONFIG_INVALID',
    (query) => {
      let error: unknown;
      try {
        build('aws', `${URL_BASE}?${query}`);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(SpurError);
      expect((error as SpurError).code).toBe('CONFIG_INVALID');
      expect((error as SpurError).message).toContain('SPUR_DATABASE_URL');
      expect((error as SpurError).message).not.toContain(URL_BASE);
      expect(JSON.stringify((error as SpurError).toJSON())).not.toContain('tls-test-pw');
      expect(created()).toEqual([]);
    },
  );

  it.each(['local', 'memory'] as const)(
    'R-08 REQ-API-002 under %s the database client config is unchanged',
    async (runtime) => {
      const url = `${URL_BASE}?sslmode=disable`;
      const api = build(runtime, url);
      try {
        expect(created()).toEqual([{ connectionString: url, applicationName: 'spur-api' }]);
      } finally {
        await api.close();
      }
    },
  );
});
