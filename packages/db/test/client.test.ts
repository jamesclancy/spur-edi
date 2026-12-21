import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { createDbClient, parseDbConnectionConfig, toPoolConfig } from '../src/client.ts';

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
