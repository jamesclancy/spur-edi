import { SpurError } from '@spur/domain';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  connectionConfigFor,
  createDbClient,
  parseDbConnectionConfig,
  toPoolConfig,
} from '../src/client.ts';

describe('createDbClient (WP-005)', () => {
  it('REQ-CON-003 a connection config is validated with Zod at the boundary', () => {
    expect(parseDbConnectionConfig({ connectionString: 'postgres://u@h/d' })).toEqual({
      connectionString: 'postgres://u@h/d',
    });
    const fields = { host: 'h', port: 5432, database: 'd', user: 'u', password: 'p', max: 5 };
    expect(parseDbConnectionConfig(fields)).toEqual(fields);
  });

  it('REQ-CON-003 an invalid config throws CONFIG_INVALID without echoing the password', () => {
    const secret = 'super-secret-value';
    let error: unknown;
    try {
      parseDbConnectionConfig({ host: 'h', port: 'x', database: 'd', user: 'u', password: secret });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SpurError);
    expect((error as SpurError).code).toBe('CONFIG_INVALID');
    expect(JSON.stringify((error as SpurError).toJSON())).not.toContain(secret);
    expect(() => parseDbConnectionConfig({ connectionString: 'mysql://x' })).toThrow(SpurError);
    expect(() => parseDbConnectionConfig({ connectionString: 'postgres://x', extra: 1 })).toThrow(
      SpurError,
    );
  });

  it('REQ-CON-003 pool options map ssl, max and application name', () => {
    expect(
      toPoolConfig({ connectionString: 'postgres://x', ssl: true, max: 3, applicationName: 'api' }),
    ).toEqual({
      connectionString: 'postgres://x',
      max: 3,
      application_name: 'api',
      ssl: { rejectUnauthorized: true },
    });
    expect(toPoolConfig({ connectionString: 'postgres://x' })).toEqual({
      connectionString: 'postgres://x',
    });
  });

  it('REQ-CON-003 createDbClient builds a Drizzle client without connecting', async () => {
    const client = createDbClient({ connectionString: 'postgres://u:p@127.0.0.1:1/d' });
    expect(typeof client.db.select).toBe('function');
    await client.close();
    expect(() => createDbClient({})).toThrow(SpurError);
  });
});

describe('connectionConfigFor (WP-533)', () => {
  const URL_OK = 'postgres://spur_app:s3cret-pw@db.internal:5432/spur';

  it('R-08 REQ-SEC-004 under aws the connection verifies the server certificate', () => {
    expect(connectionConfigFor('aws', URL_OK)).toEqual({ connectionString: URL_OK, ssl: true });
    expect(toPoolConfig(connectionConfigFor('aws', URL_OK)).ssl).toEqual({
      rejectUnauthorized: true,
    });
    for (const strict of [
      'sslmode=require',
      'sslmode=verify-full',
      'sslmode=verify-ca',
      'ssl=true',
      'ssl=1',
      'ssl=true&sslmode=verify-full',
      'application_name=x',
    ]) {
      const url = `${URL_OK}?${strict}`;
      const config = connectionConfigFor('aws', url);
      expect(config).toEqual({ connectionString: url, ssl: true });
      // What node-postgres makes of it, URL settings merged over the ssl option: verified TLS.
      // The typings say boolean; at run time it is `true` or the TLS options object.
      const ssl: unknown = new pg.Client(toPoolConfig(config)).ssl;
      expect(ssl, strict).toBeTruthy();
      if (typeof ssl === 'object' && ssl !== null) {
        expect(Reflect.get(ssl, 'rejectUnauthorized'), strict).not.toBe(false);
      }
    }
  });

  it.each([
    'sslmode=disable',
    'sslmode=allow',
    'sslmode=prefer',
    'ssl=false',
    'SSLMODE=Disable',
    'application_name=x&sslmode=prefer',
    'sslmode=no-verify',
    'ssl=0',
    'ssl=no-verify',
    'uselibpqcompat=true&sslmode=require',
    // Allow-list: anything but ssl=true|1 and sslmode=require|verify-ca|verify-full is refused.
    'ssl=',
    'ssl=off',
    'ssl=%20',
    'ssl=yes',
    'ssl=true&ssl=',
    'sslmode=',
    'sslmode=strict',
    'uselibpqcompat=false',
  ])('R-08 REQ-SEC-004 under aws a URL with %s is CONFIG_INVALID without the URL', (query) => {
    let error: unknown;
    try {
      connectionConfigFor('aws', `${URL_OK}?${query}`);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SpurError);
    expect((error as SpurError).code).toBe('CONFIG_INVALID');
    expect((error as SpurError).message).toContain('SPUR_DATABASE_URL');
    const shown = JSON.stringify({
      m: (error as SpurError).message,
      j: (error as SpurError).toJSON(),
    });
    expect(shown).not.toContain('s3cret-pw');
    expect(shown).not.toContain('db.internal');
  });

  it('R-08 the error names the variable the caller gives', () => {
    expect(() =>
      connectionConfigFor('aws', `${URL_OK}?sslmode=disable`, 'SPUR_MIGRATION_DATABASE_URL'),
    ).toThrow(/SPUR_MIGRATION_DATABASE_URL/);
  });

  it.each(['local', 'memory'] as const)(
    'R-08 under %s the config is the URL alone, whatever it says about TLS',
    (runtime) => {
      expect(connectionConfigFor(runtime, URL_OK)).toEqual({ connectionString: URL_OK });
      const off = `${URL_OK}?sslmode=disable`;
      expect(connectionConfigFor(runtime, off)).toEqual({ connectionString: off });
    },
  );
});
