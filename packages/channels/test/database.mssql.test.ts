import { randomBytes } from 'node:crypto';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import sql from 'mssql';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mssqlDialect, registerDatabaseChannel } from '../src/database/index.ts';
import { toChannelError } from '../src/errors.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { testChannel } from '../src/test-connection.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { databaseAdapterSuite, type OrderIn } from './database-suite.ts';

// WP-708 AC2, opt-in (Q-746 point 3): the adapter suite against a real SQL Server, run by a
// human with `pnpm test:mssql` in packages/channels. It starts Microsoft's official image,
// whose licence (EULA) the person running it accepts; SPUR_MSSQL_IMAGE picks another tag.
// CI runs the same suite against the recorded fake connection (database-dialects.test.ts).

const IMAGE = process.env.SPUR_MSSQL_IMAGE ?? 'mcr.microsoft.com/mssql/server:2022-latest';
const SA_PASSWORD = `Sa-${randomBytes(12).toString('hex')}!`;
const REF = 'channel/partnerdb';

let server: StartedTestContainer;
let admin: sql.ConnectionPool;
let port = 0;

const SCHEMA = `
CREATE TABLE orders_out (
  id BIGINT IDENTITY(1, 1) PRIMARY KEY, order_no NVARCHAR(64) NOT NULL,
  amount DECIMAL(12, 2) NOT NULL DEFAULT 0, quantity INT NOT NULL DEFAULT 0,
  rush BIT NOT NULL DEFAULT 0, created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  exported BIT NOT NULL DEFAULT 0);
CREATE TABLE orders_in (
  id BIGINT PRIMARY KEY, order_no NVARCHAR(64) NOT NULL UNIQUE,
  amount DECIMAL(12, 2), note NVARCHAR(MAX));`;

beforeAll(async () => {
  server = await new GenericContainer(IMAGE)
    .withEnvironment({ ACCEPT_EULA: 'Y', MSSQL_SA_PASSWORD: SA_PASSWORD, MSSQL_PID: 'Developer' })
    .withExposedPorts(1433)
    .withWaitStrategy(Wait.forLogMessage(/SQL Server is now ready for client connections/))
    .withStartupTimeout(300_000)
    .start();
  port = server.getMappedPort(1433);
  const base = {
    server: '127.0.0.1',
    port,
    user: 'sa',
    password: SA_PASSWORD,
    options: { encrypt: false, trustServerCertificate: true },
  };
  // The server logs "ready" a moment before it accepts logins.
  for (let i = 0; ; i++) {
    try {
      const master = await new sql.ConnectionPool(base).connect();
      await master.request().batch('CREATE DATABASE partnerdb');
      await master.close();
      break;
    } catch (error) {
      if (i >= 30) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  admin = await new sql.ConnectionPool({ ...base, database: 'partnerdb' }).connect();
  await admin.request().batch(SCHEMA);
});

afterAll(async () => {
  await admin?.close();
  await server?.stop();
});

const conn = () => ({ host: '127.0.0.1', port, database: 'partnerdb', user: 'sa', tls: false });

databaseAdapterSuite({
  dialect: 'mssql',
  criterion: 'WP-708 AC2',
  options: () => ({}),
  secrets: () => ({ password: SA_PASSWORD }),
  conn,
  watermarkQuery:
    'SELECT id, order_no FROM orders_out WHERE id > COALESCE(:watermark, 0) ORDER BY id OFFSET 0 ROWS',
  unexportedQuery:
    'SELECT id, order_no FROM orders_out WHERE exported = 0 ORDER BY id OFFSET 0 ROWS',
  markUpdate: 'UPDATE orders_out SET exported = 1 WHERE id = :id',
  reset: async () => {
    await admin.request().batch('TRUNCATE TABLE orders_out; TRUNCATE TABLE orders_in;');
  },
  addOrders: async (count, from = 1) => {
    for (let i = from; i < from + count; i++) {
      await admin
        .request()
        .input('id', sql.BigInt, i)
        .input('no', sql.NVarChar, `PO-${i}`)
        .query(
          'SET IDENTITY_INSERT orders_out ON; ' +
            'INSERT INTO orders_out (id, order_no) VALUES (@id, @no); ' +
            'SET IDENTITY_INSERT orders_out OFF;',
        );
    }
  },
  exportedCount: async () => {
    const result = await admin
      .request()
      .query('SELECT COUNT(*) AS n FROM orders_out WHERE exported = 1');
    return Number(result.recordset[0]?.n);
  },
  ordersIn: async () => {
    const result = await admin
      .request()
      .query('SELECT id, order_no, note FROM orders_in ORDER BY id');
    return (result.recordset as OrderIn[]).map((r) => ({ ...r, id: String(r.id) }));
  },
  insertOrderIn: async (row) => {
    await admin
      .request()
      .input('id', sql.BigInt, Number(row.id))
      .input('no', sql.NVarChar, row.order_no)
      .input('note', sql.NVarChar, row.note)
      .query('INSERT INTO orders_in (id, order_no, note) VALUES (@id, @no, @note)');
  },
});

describe('WP-708 mssql dialect against a real SQL Server', () => {
  it('Q-745 point 2 SPEC-Q-950 DECIMAL comes back as an exact string; MONEY asks for a CAST', async () => {
    const session = await mssqlDialect.connect({
      host: '127.0.0.1',
      servername: undefined,
      port,
      database: 'partnerdb',
      user: 'sa',
      password: SA_PASSWORD,
      tls: false,
      connectTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
    });
    try {
      expect(
        await session.select(
          'SELECT CAST(1.5 AS DECIMAL(12, 2)) AS a, CAST(12.3456 AS SMALLMONEY) AS b, ' +
            'CAST(CAST(123456789012345678.99 AS DECIMAL(20, 2)) AS VARCHAR(40)) AS c',
          [],
          { maxRows: 1 },
        ),
      ).toEqual([{ a: '1.50', b: '12.3456', c: '123456789012345678.99' }]);
      const money = await session
        .select('SELECT CAST(1 AS MONEY) AS m', [], { maxRows: 1 })
        .catch((e: unknown) => toChannelError(e));
      expect(money).toMatchObject({ code: 'CONFIG_INVALID' });
    } finally {
      await session.close();
    }
  });

  it('WP-708 AC3 REQ-SEC-004 under aws the server’s self-signed certificate is CHANNEL_AUTH', async () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerDatabaseChannel(registry, {
      destinations: { enforce: true, allowedNetworks: ['127.0.0.0/8'] },
    });
    const channel: CompiledChannel = {
      id: '0190a8f0-0000-7000-8000-0000000000db',
      code: 'MSSQL-OUT',
      name: 'Partner SQL Server',
      direction: 'out',
      type: 'database',
      settings: { ...conn(), tls: true, dialect: 'mssql', table: 'orders_in' },
      secretRef: REF,
      timezone: 'UTC',
      archive: false,
    };
    const result = await testChannel(channel, {
      registry,
      secrets: createStaticSecretStore({ [REF]: { password: SA_PASSWORD } }),
      clock: new TestClock('2026-06-01T10:00:00.000Z'),
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
  });
});
