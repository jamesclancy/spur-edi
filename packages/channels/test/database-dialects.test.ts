import { readdirSync, readFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { fileURLToPath } from 'node:url';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import mysql from 'mysql2';
import { describe, expect, it } from 'vitest';
import {
  createMssqlDialect,
  type DatabaseConnectOptions,
  type DatabaseDialect,
  type MssqlConnect,
  mssqlConfig,
  mssqlConnector,
  mssqlDialect,
  mssqlDriver,
  mssqlFailure,
  mssqlValue,
  mysqlCappedSelect,
  mysqlConnectionOptions,
  mysqlDialect,
  mysqlFailure,
  registerDatabaseChannel,
  scanSql,
} from '../src/database/index.ts';
import type { DestinationResolver } from '../src/destination/index.ts';
import { ChannelFailure, toChannelError } from '../src/errors.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { testChannel } from '../src/test-connection.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { adapterSetup, databaseAdapterSuite } from './database-suite.ts';
import { captureLogger } from './helpers.ts';
import { createMssqlFake } from './mssql-fake.ts';

const fake = createMssqlFake();
const fakeDialect = createMssqlDialect(fake.connect);

const mssqlHarness = {
  dialect: 'mssql',
  criterion: 'WP-708 AC2',
  options: () => ({ dialects: { mssql: fakeDialect } }),
  secrets: () => ({ password: fake.state.password }),
  conn: () => ({ host: 'partner-db.example.test', database: 'partnerdb', user: 'spur' }),
  watermarkQuery:
    'SELECT id, order_no FROM orders_out WHERE id > COALESCE(:watermark, 0) ORDER BY id OFFSET 0 ROWS',
  unexportedQuery:
    'SELECT id, order_no FROM orders_out WHERE exported = 0 ORDER BY id OFFSET 0 ROWS',
  markUpdate: 'UPDATE orders_out SET exported = 1 WHERE id = :id',
  ...fake.harness,
} as const;
databaseAdapterSuite(mssqlHarness);

const REF = 'channel/db';
const PASSWORD = 'dialect-secret-password';
const settingsOf = (dialect: string, extra: Record<string, unknown> = {}) => ({
  dialect,
  host: 'partner-db.example.test',
  database: 'partnerdb',
  user: 'spur',
  table: 'orders_in',
  ...extra,
});
const channel = (settings: Record<string, unknown>): CompiledChannel => ({
  id: '0190a8f0-0000-7000-8000-0000000000d9',
  code: 'DB-OUT',
  name: 'Partner database',
  direction: 'out',
  type: 'database',
  settings: settings as CompiledChannel['settings'],
  secretRef: REF,
  timezone: 'UTC',
  archive: false,
});

/** A dialect that records connects and never opens a socket. */
function spy(dialect: DatabaseDialect) {
  const connects: DatabaseConnectOptions[] = [];
  const wrapped: DatabaseDialect = {
    ...dialect,
    async connect(options) {
      connects.push(options);
      throw new Error('no connection in unit tests');
    },
  };
  return { connects, wrapped };
}

async function probe(
  dialect: 'mysql' | 'mssql',
  options: Record<string, unknown>,
  settings: Record<string, unknown> = {},
) {
  const { connects, wrapped } = spy(dialect === 'mysql' ? mysqlDialect : mssqlDialect);
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerDatabaseChannel(registry, {
    destinations: { enforce: false, allowedNetworks: [] },
    ...options,
    dialects: { [dialect]: wrapped },
  });
  const logger = captureLogger();
  const result = await testChannel(channel(settingsOf(dialect, settings)), {
    registry,
    secrets: createStaticSecretStore({ [REF]: { password: PASSWORD, caCert: 'PEM' } }),
    clock: new TestClock('2026-06-01T10:00:00.000Z'),
    logger,
  });
  return { result, connects, logger };
}

describe('WP-708 dialect settings', () => {
  it('WP-708 AC6 saving a channel with an unknown dialect answers CONFIG_INVALID', () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerDatabaseChannel(registry, { destinations: { enforce: false, allowedNetworks: [] } });
    for (const dialect of ['oracle', 'MySQL', '', 'sqlite']) {
      expect(() => registry.parseSettings('database', 'out', settingsOf(dialect))).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    }
    for (const dialect of ['postgres', 'mysql', 'mssql']) {
      expect(registry.parseSettings('database', 'out', settingsOf(dialect))).toMatchObject({
        dialect,
      });
    }
  });

  it('WP-708 REQ-CH-005 each dialect connects on its default port with the pinned CA', async () => {
    const mysqlProbe = await probe('mysql', {});
    expect(mysqlProbe.connects[0]).toMatchObject({ port: 3306, tls: { ca: 'PEM' } });
    const mssqlProbe = await probe('mssql', {});
    expect(mssqlProbe.connects[0]).toMatchObject({ port: 1433, tls: { ca: 'PEM' } });
  });
});

describe('WP-708 statement building (Q-745 points 4 and 5)', () => {
  it('WP-708 AC1 mysql quotes with backticks, binds ? and upserts ON DUPLICATE KEY UPDATE', () => {
    expect(mysqlDialect.quoteIdentifier('shop.orders_in')).toBe('`shop`.`orders_in`');
    expect(mysqlDialect.quoteIdentifier('a`b')).toBe('`a``b`');
    expect(mysqlDialect.placeholder(3)).toBe('?');
    expect(mysqlDialect.insertStatement('orders_in', ['id', 'note'])).toBe(
      'INSERT INTO `orders_in` (`id`, `note`) VALUES (?, ?)',
    );
    expect(mysqlDialect.insertStatement('orders_in', ['id', 'note'], ['id'])).toBe(
      'INSERT INTO `orders_in` (`id`, `note`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `note` = VALUES(`note`)',
    );
    expect(mysqlDialect.insertStatement('orders_in', ['id'], ['id'])).toBe(
      'INSERT INTO `orders_in` (`id`) VALUES (?) ON DUPLICATE KEY UPDATE `id` = `id`',
    );
  });

  it('WP-708 AC2 mssql quotes with brackets, binds @pN, caps with TOP and upserts with MERGE', async () => {
    expect(mssqlDialect.quoteIdentifier('dbo.orders_in')).toBe('[dbo].[orders_in]');
    expect(mssqlDialect.quoteIdentifier('a]b')).toBe('[a]]b]');
    expect(mssqlDialect.placeholder(2)).toBe('@p2');
    expect(mssqlDialect.insertStatement('orders_in', ['id', 'note'])).toBe(
      'INSERT INTO [orders_in] ([id], [note]) VALUES (@p1, @p2)',
    );
    expect(mssqlDialect.insertStatement('orders_in', ['id', 'note'], ['id'])).toBe(
      'MERGE INTO [orders_in] WITH (HOLDLOCK) AS spur_target USING (VALUES (@p1, @p2)) ' +
        'AS spur_source ([id], [note]) ON spur_target.[id] = spur_source.[id] ' +
        'WHEN MATCHED THEN UPDATE SET [note] = spur_source.[note] ' +
        'WHEN NOT MATCHED THEN INSERT ([id], [note]) VALUES (spur_source.[id], spur_source.[note]);',
    );
    expect(mssqlDialect.insertStatement('orders_in', ['id'], ['id'])).not.toContain(
      'MATCHED THEN UPDATE',
    );
    await fake.harness.reset();
    const session = await fakeDialect.connect({
      host: '127.0.0.1',
      servername: undefined,
      port: 1433,
      database: 'partnerdb',
      user: 'spur',
      password: fake.state.password,
      tls: false,
      connectTimeoutMs: 1_000,
      statementTimeoutMs: 1_000,
    });
    await session.select('SELECT * FROM [orders_in] WHERE 1 = 0', [], { maxRows: 0 });
    await session.close();
    expect(fake.state.log.map((l) => l.text)).toEqual([
      'SELECT TOP (0) * FROM (\nSELECT * FROM [orders_in] WHERE 1 = 0\n) AS spur_rows',
    ]);
  });

  it('WP-708 AC2 a write is one transaction: BEGIN, one statement per row, COMMIT', async () => {
    await fake.harness.reset();
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerDatabaseChannel(registry, {
      destinations: { enforce: false, allowedNetworks: [] },
      dialects: { mssql: fakeDialect },
    });
    const settings = settingsOf('mssql');
    await testChannel(channel(settings), {
      registry,
      secrets: createStaticSecretStore({ [REF]: { password: fake.state.password } }),
      clock: new TestClock('2026-06-01T10:00:00.000Z'),
    });
    expect(fake.state.log.map((l) => l.text)).toEqual([
      'BEGIN',
      'SELECT TOP (0) * FROM (\nSELECT * FROM [orders_in] WHERE 1 = 0\n) AS spur_rows',
      'COMMIT',
    ]);
  });

  it('Q-745 point 5 WP-708 the scanner follows each dialect’s quoting', () => {
    // MySQL backticks and SQL Server brackets are quoted identifiers that can hold ; and '.
    expect(scanSql("SELECT `a;'b` FROM t WHERE x = :w", 'mysql')).toMatchObject({
      semicolon: false,
      names: ['w'],
    });
    expect(scanSql("SELECT [a;'b]]c] FROM t WHERE x = :w", 'mssql')).toMatchObject({
      semicolon: false,
      names: ['w'],
    });
    // Outside its dialect the same quote is not an identifier, so the ; is seen.
    expect(scanSql("SELECT [x'] FROM t; DROP TABLE t; SELECT ['] FROM u", 'mssql').semicolon).toBe(
      true,
    );
    expect(scanSql('SELECT 1 # c ;\nFROM t', 'mysql').semicolon).toBe(false);
    expect(scanSql('SELECT 1 /*! ; DROP TABLE t */', 'mysql').unsupported).toBe(true);
    expect(scanSql('SELECT 1 --1\nFROM t', 'mysql').unsupported).toBe(true);
    expect(scanSql('SELECT 1 -- note\nFROM t', 'mysql').unsupported).toBe(false);
    expect(scanSql('SELECT (1))', 'postgres').balanced).toBe(false);
    // Nested block comments end at the matching */ (PostgreSQL, SQL Server), MySQL at the first.
    expect(scanSql('SELECT 1 /* /* */ ; */', 'mssql').semicolon).toBe(false);
    expect(scanSql('SELECT 1 /* /* */ ; */', 'postgres').semicolon).toBe(false);
    expect(scanSql('SELECT 1 /* /* */ ; */', 'mysql').semicolon).toBe(true);
    expect(scanSql('SELECT 1 /* never closed /* */', 'mssql').semicolon).toBe(false);
    expect(scanSql("SELECT f(1, ')') FROM t", 'mssql').balanced).toBe(true);
  });

  it('Q-745 point 5 SPEC-Q-950 an inbound statement that can hold a second one is CONFIG_INVALID', () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerDatabaseChannel(registry, { destinations: { enforce: false, allowedNetworks: [] } });
    const inbound = (dialect: string, query: string, update: string) => ({
      dialect,
      host: 'partner-db.example.test',
      database: 'partnerdb',
      user: 'spur',
      query,
      postAction: 'update',
      update,
    });
    const ok = 'UPDATE t SET a = CASE WHEN b = 1 THEN 2 ELSE 3 END, "end" = 1 WHERE id = :id';
    expect(
      registry.parseSettings('database', 'in', inbound('mssql', 'SELECT id FROM t', ok)),
    ).toBeTruthy();
    const numbers = 'SELECT 1.5 AS a, 0x1F AS b, 2e3 AS c, .5 AS d, t.c1 FROM t /* x /* y */ z */';
    expect(registry.parseSettings('database', 'in', inbound('mssql', numbers, ok))).toBeTruthy();
    for (const [dialect, query, update] of [
      ['mssql', 'SELECT id FROM t', 'UPDATE t SET a = 1 WHERE id = :id DELETE FROM t'],
      ['mssql', 'SELECT id FROM t', 'UPDATE t SET a = 1 WHERE id = :id SET LOCK_TIMEOUT 0'],
      ['mssql', 'SELECT id FROM t', 'UPDATE t SET a = 1 WHERE id = :id EXEC sp_who'],
      ['mssql', 'SELECT id FROM t', 'UPDATE t SET a = 1 WHERE id = :id --x\rDELETE FROM t'],
      ['mssql', 'SELECT id FROM t', 'UPDATE t SET a = 1 WHERE id = 1DELETE FROM t'],
      ['mssql', 'SELECT 1 AS a) x DELETE FROM t SELECT * FROM (SELECT 1 AS b', ok],
      ['postgres', 'SELECT 1 AS a) x UNION SELECT 2 AS b', ok.replace('"end"', 'c')],
      ['mysql', 'SELECT 1 /*! ) x */', 'UPDATE t SET a = 1 WHERE id = :id'],
      // Review round 1: T-SQL and PostgreSQL nest block comments; T-SQL numbers end at a letter.
      [
        'mssql',
        "SELECT id FROM t /* /* */ ' */ ) x DELETE FROM t SELECT * FROM (SELECT 1 AS b --'",
        ok,
      ],
      [
        'mssql',
        'SELECT id FROM t',
        "UPDATE t SET a = 1 WHERE id = :id /* /* */ ' */ DELETE FROM t --'",
      ],
      ['mssql', 'SELECT id FROM t', "UPDATE t SET a = 0x0waitfor delay '00:00:10' WHERE id = :id"],
      ['mssql', 'SELECT id FROM t', "UPDATE t SET a = 1e1waitfor delay '00:00:10' WHERE id = :id"],
      ['mssql', 'SELECT id FROM t', "UPDATE t SET a = .5waitfor delay '00:00:10' WHERE id = :id"],
      [
        'postgres',
        "SELECT id FROM t /* /* */ ' */ ) x UNION SELECT 1 AS b --'",
        ok.replace('"end"', 'c'),
      ],
    ] as const) {
      expect(() =>
        registry.parseSettings('database', 'in', inbound(dialect, query, update)),
      ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    }
  });
});

describe('WP-708 TLS, destinations and failures', () => {
  const privateResolver: DestinationResolver = async () => [{ address: '10.1.2.3', family: 4 }];
  const publicResolver: DestinationResolver = async () => [{ address: '93.184.216.34', family: 4 }];

  it.each(['mysql', 'mssql'] as const)(
    'WP-708 AC4 REQ-SEC-012 under aws a private address is refused before connecting (%s)',
    async (dialect) => {
      const aws = {
        destinations: { enforce: true, allowedNetworks: [] },
        resolve: privateResolver,
      };
      const { result, connects } = await probe(dialect, aws);
      expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
      expect(connects).toEqual([]);
      const allowed = await probe(dialect, {
        destinations: { enforce: true, allowedNetworks: ['10.0.0.0/8'] },
        resolve: privateResolver,
      });
      expect(allowed.connects[0]).toMatchObject({
        host: '10.1.2.3',
        servername: 'partner-db.example.test',
      });
    },
  );

  it.each(['mysql', 'mssql'] as const)(
    'WP-708 AC3 REQ-SEC-004 under aws a stored tls false is CHANNEL_AUTH before connecting (%s)',
    async (dialect) => {
      const aws = { destinations: { enforce: true, allowedNetworks: [] }, resolve: publicResolver };
      const registry = createChannelRegistry(createChannelSettingsRegistry());
      registerDatabaseChannel(registry, aws);
      expect(() =>
        registry.parseSettings('database', 'out', settingsOf(dialect, { tls: false })),
      ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
      const { connects, wrapped } = spy(dialect === 'mysql' ? mysqlDialect : mssqlDialect);
      const out = createChannelRegistry(createChannelSettingsRegistry());
      registerDatabaseChannel(out, { ...aws, dialects: { [dialect]: wrapped } });
      const adapter = out.get('database', 'out');
      const parsed = {
        ...(out.parseSettings('database', 'out', settingsOf(dialect)) as object),
        tls: false,
      };
      const error = await adapter
        .test(parsed, { password: PASSWORD })
        .catch((e: unknown) => toChannelError(e));
      expect(error).toMatchObject({ code: 'CHANNEL_AUTH' });
      expect(connects).toEqual([]);
    },
  );

  it('WP-708 AC3 REQ-SEC-004 mssql encrypts and verifies the certificate against the host name', () => {
    const config = mssqlConfig({
      host: '93.184.216.34',
      servername: 'partner-db.example.test',
      port: 1433,
      database: 'partnerdb',
      user: 'spur',
      password: PASSWORD,
      tls: { ca: 'PEM' },
      connectTimeoutMs: 5_000,
      statementTimeoutMs: 30_000,
    });
    expect(config).toMatchObject({
      server: '93.184.216.34',
      requestTimeout: 30_000,
      options: {
        encrypt: true,
        trustServerCertificate: false,
        serverName: 'partner-db.example.test',
        cryptoCredentialsDetails: { ca: 'PEM', minVersion: 'TLSv1.2' },
      },
    });
  });

  it('WP-708 AC3 REQ-SEC-004 a mysql server that offers no TLS is CHANNEL_AUTH', async () => {
    // mysql2's own server sends a greeting without the SSL capability (flag 0x800).
    const server = mysql.createServer((conn) => {
      conn.on('error', () => undefined);
      conn.serverHandshake({
        protocolVersion: 10,
        serverVersion: '8.4.0',
        connectionId: 1,
        statusFlags: 2,
        characterSet: 8,
        capabilityFlags: 0xf7ff,
      } as never);
    });
    const net = (server as unknown as { _server: import('node:net').Server })._server;
    await new Promise<void>((resolve) => net.listen(0, '127.0.0.1', resolve));
    try {
      const error = await mysqlDialect
        .connect({
          host: '127.0.0.1',
          servername: 'localhost',
          port: (net.address() as AddressInfo).port,
          database: 'partnerdb',
          user: 'spur',
          password: PASSWORD,
          tls: {},
          connectTimeoutMs: 5_000,
          statementTimeoutMs: 5_000,
        })
        .catch((e: unknown) => toChannelError(e));
      expect(error).toMatchObject({ code: 'CHANNEL_AUTH', details: { failure: 'tls-required' } });
    } finally {
      await new Promise<void>((resolve) => net.close(() => resolve()));
    }
  });

  it.each([
    [{ code: 'HANDSHAKE_NO_SSL_SUPPORT' }, 'CHANNEL_AUTH'],
    [{ code: 'HANDSHAKE_SSL_ERROR' }, 'CHANNEL_AUTH'],
    [{ errno: 3159, sqlState: 'HY000' }, 'CHANNEL_AUTH'],
    [{ errno: 1045, sqlState: '28000', code: 'ER_ACCESS_DENIED_ERROR' }, 'CHANNEL_AUTH'],
    [{ errno: 1062, sqlState: '23000', code: 'ER_DUP_ENTRY' }, 'CHANNEL_REJECTED'],
    [{ errno: 3024, sqlState: 'HY000' }, 'CHANNEL_UNREACHABLE'],
    [{ errno: 1040, sqlState: '08004' }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'PROTOCOL_CONNECTION_LOST' }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'ECONNREFUSED' }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 'CHANNEL_AUTH'],
  ])('WP-708 AC3 a mysql failure %j maps to %s with a fixed message', (fields, code) => {
    const raw = Object.assign(new Error(`secret ${PASSWORD} Duplicate entry 'x'`), fields);
    const error = toChannelError(mysqlFailure(raw));
    expect(error.code).toBe(code);
    expect(JSON.stringify({ m: error.message, d: error.details })).not.toMatch(/secret|entry/);
  });

  const cause = (code: string) =>
    Object.assign(new Error(`cert for 10.0.0.1 ${PASSWORD}`), { code });
  it.each([
    [{ code: 'EENCRYPT' }, 'CHANNEL_AUTH'],
    [{ code: 'ELOGIN' }, 'CHANNEL_AUTH'],
    [{ code: 'EREQUEST', number: 18456 }, 'CHANNEL_AUTH'],
    [{ code: 'EREQUEST', number: 2627 }, 'CHANNEL_REJECTED'],
    [{ code: 'EREQUEST', number: 208 }, 'CHANNEL_REJECTED'],
    [{ code: 'ETIMEOUT' }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'ECONNCLOSED' }, 'CHANNEL_UNREACHABLE'],
    [
      {
        code: 'ESOCKET',
        originalError: { code: 'ESOCKET', cause: cause('DEPTH_ZERO_SELF_SIGNED_CERT') },
      },
      'CHANNEL_AUTH',
    ],
    [
      {
        code: 'ESOCKET',
        originalError: { code: 'ESOCKET', cause: cause('ERR_TLS_CERT_ALTNAME_INVALID') },
      },
      'CHANNEL_AUTH',
    ],
    [
      { code: 'ESOCKET', originalError: { code: 'ESOCKET', cause: cause('ECONNREFUSED') } },
      'CHANNEL_UNREACHABLE',
    ],
    [{ code: 'ESOCKET' }, 'CHANNEL_UNREACHABLE'],
  ])('WP-708 AC3 an mssql failure %j maps to %s with a fixed message', (fields, code) => {
    const { originalError, ...rest } = fields as { originalError?: { code: string; cause: Error } };
    const raw = Object.assign(new Error(`Login failed for ${PASSWORD}`), rest);
    if (originalError !== undefined) {
      Object.assign(raw, {
        originalError: Object.assign(new Error('Failed to connect'), originalError),
      });
    }
    const error = toChannelError(mssqlFailure(raw));
    expect(error.code).toBe(code);
    expect(JSON.stringify({ m: error.message, d: error.details })).not.toMatch(
      /secret|Login|10\.0/,
    );
    expect(JSON.stringify(error)).not.toContain(PASSWORD);
  });

  it('WP-708 REQ-CH-004 REQ-SEC-003 a refused mssql login keeps the password out of logs and answers', async () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerDatabaseChannel(registry, {
      destinations: { enforce: false, allowedNetworks: [] },
      dialects: { mssql: fakeDialect },
    });
    const logger = captureLogger();
    const result = await testChannel(channel(settingsOf('mssql')), {
      registry,
      secrets: createStaticSecretStore({ [REF]: { password: PASSWORD } }),
      clock: new TestClock('2026-06-01T10:00:00.000Z'),
      logger,
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    expect(JSON.stringify([result, logger.lines])).not.toContain(PASSWORD);
  });
});

describe('WP-708 dependencies', () => {
  it('WP-708 AC5 mysql2 and mssql are declared only by packages/channels', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const declaring: string[] = [];
    for (const group of ['apps', 'packages', 'tools', 'infra']) {
      for (const dir of readdirSync(`${root}${group}`, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        let text: string;
        try {
          text = readFileSync(`${root}${group}/${dir.name}/package.json`, 'utf8');
        } catch {
          continue;
        }
        const pkg = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
        const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
        if ('mysql2' in deps || 'mssql' in deps) declaring.push(`${group}/${dir.name}`);
      }
    }
    expect(declaring).toEqual(['packages/channels']);
  });
});

/** A local TCP server that counts connections and closes each one at once. */
async function closingServer(): Promise<{ server: Server; port: number; seen: () => number }> {
  let count = 0;
  const server = createServer((socket) => {
    count++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port, seen: () => count };
}
const stop = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

const CONNECT = {
  host: '127.0.0.1',
  servername: 'db.invalid',
  port: 1,
  database: 'partnerdb',
  user: 'spur',
  password: PASSWORD,
  tls: false,
  connectTimeoutMs: 5_000,
  statementTimeoutMs: 5_000,
} as const;

describe('WP-708 review round 1: rerouting, decimals, ordering, MySQL settings', () => {
  it('REQ-SEC-012 WP-708 AC4 the mssql connector refuses a server-sent reroute to another host or port', async () => {
    const { server, port, seen } = await closingServer();
    try {
      const connector = mssqlConnector('127.0.0.1', port);
      for (const target of [
        { host: '10.0.0.5', port },
        { host: '169.254.169.254', port: 80 },
        { host: '127.0.0.1', port: port + 1 },
      ]) {
        await expect(connector(target)).rejects.toMatchObject({ kind: 'destination' });
      }
      const socket = await connector({ host: '127.0.0.1', port });
      socket.destroy();
      expect(seen()).toBe(1);
      const routed = Object.assign(new Error('Failed to connect to 10.0.0.5'), {
        code: 'ESOCKET',
        originalError: Object.assign(new Error('x'), {
          code: 'ESOCKET',
          cause: new ChannelFailure('destination'),
        }),
      });
      expect(toChannelError(mssqlFailure(routed))).toMatchObject({
        code: 'CHANNEL_UNREACHABLE',
        details: { failure: 'destination' },
      });
    } finally {
      await stop(server);
    }
  });

  it('REQ-SEC-012 WP-708 AC4 the mssql driver opens its socket through the connector, to the checked address', async () => {
    const { server, port, seen } = await closingServer();
    try {
      const config = mssqlConfig({ ...CONNECT, port });
      const targets: unknown[] = [];
      const own = config.options?.connector as unknown as (t: unknown) => Promise<unknown>;
      // A name the system cannot resolve: a socket opened to it instead would never connect.
      const routed = { ...config, server: 'db.invalid' };
      routed.options = {
        ...config.options,
        connector: ((t: { host: string; port: number }) => {
          targets.push(t);
          return own({ host: '127.0.0.1', port: t.port });
        }) as never,
      };
      await expect(mssqlDriver(routed)).rejects.toBeDefined();
      expect(targets[0]).toMatchObject({ host: 'db.invalid', port });
      expect(seen()).toBeGreaterThanOrEqual(1);
      expect(mssqlConfig({ ...CONNECT, port }).options?.connector).toBeTypeOf('function');
    } finally {
      await stop(server);
    }
  });

  it('Q-745 point 2 SPEC-Q-950 mssql DECIMAL, NUMERIC and SMALLMONEY become exact decimal strings', () => {
    expect(mssqlValue({ type: 'decimal', precision: 12, scale: 2 }, 1.5)).toBe('1.50');
    expect(mssqlValue({ type: 'numeric', precision: 15, scale: 3 }, 123456789012.345)).toBe(
      '123456789012.345',
    );
    expect(mssqlValue({ type: 'decimal', precision: 15, scale: 0 }, 999999999999999)).toBe(
      '999999999999999',
    );
    expect(mssqlValue({ type: 'smallmoney' }, 12.3456)).toBe('12.3456');
    expect(mssqlValue({ type: 'decimal', precision: 38, scale: 2 }, null)).toBeNull();
    expect(mssqlValue({ type: 'float' }, 0.1)).toBe(0.1);
    expect(mssqlValue({ type: 'bigint' }, '9007199254740993')).toBe('9007199254740993');
    for (const column of [
      { type: 'money' },
      { type: 'decimal', precision: 16, scale: 2 },
      { type: 'numeric', precision: 38, scale: 0 },
    ]) {
      expect(() => mssqlValue(column, 1)).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID', details: { field: 'query' } }),
      );
    }
  });

  it('Q-745 point 2 WP-708 AC2 an mssql read converts by column type and orders the TOP by the watermark', async () => {
    const texts: string[] = [];
    const stub: MssqlConnect = async () => ({
      async query(text, _params, out) {
        texts.push(text);
        const money = text.includes('price');
        out?.columns({
          id: { type: 'bigint' },
          amount: { type: 'decimal', precision: 12, scale: 2 },
          ...(money ? { price: { type: 'money' } } : {}),
        });
        out?.row({ id: '1', amount: 1.5, ...(money ? { price: 2 } : {}) });
        return 0;
      },
      begin: async () => undefined,
      commit: async () => undefined,
      rollback: async () => undefined,
      close: async () => undefined,
      destroy: () => undefined,
    });
    const session = await createMssqlDialect(stub).connect({ ...CONNECT, port: 1433 });
    expect(
      await session.select('SELECT id, amount FROM t', [], { maxRows: 5, orderBy: 'id' }),
    ).toEqual([{ id: '1', amount: '1.50' }]);
    expect(texts[0]).toBe(
      'SELECT TOP (5) * FROM (\nSELECT id, amount FROM t\n) AS spur_rows ORDER BY [id]',
    );
    const error = await session
      .select('SELECT id, amount, price FROM t', [], { maxRows: 5 })
      .catch((e: unknown) => toChannelError(e));
    expect(error).toMatchObject({ code: 'CONFIG_INVALID' });
    await session.close();
  });

  it('SPEC-Q-950 WP-708 AC2 a watermark poll on mssql orders the capped rows by the watermark column', async () => {
    await fake.harness.reset();
    await fake.harness.addOrders(2);
    const s = adapterSetup(mssqlHarness);
    await s.poll({ query: mssqlHarness.watermarkQuery, watermarkColumn: 'id' });
    expect(fake.state.log.map((l) => l.text).filter((t) => t.startsWith('SELECT TOP'))).toEqual([
      `SELECT TOP (10001) * FROM (\n${mssqlHarness.watermarkQuery.replace(':watermark', '@p1')}\n) AS spur_rows ORDER BY [id]`,
    ]);
  });

  it('REQ-SEC-004 WP-708 AC3 mysql verifies the certificate against the configured name', () => {
    const options = mysqlConnectionOptions({ ...CONNECT, port: 3306, tls: { ca: 'PEM' } });
    expect(options).toMatchObject({
      host: 'db.invalid',
      multipleStatements: false,
      ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2', ca: 'PEM' },
    });
    expect(mysqlConnectionOptions({ ...CONNECT, port: 3306 }).ssl).toBeUndefined();
  });

  it('REQ-SEC-012 WP-708 AC4 mysql opens its socket to the checked address, never the name again', async () => {
    const { server, port, seen } = await closingServer();
    try {
      // `db.invalid` cannot resolve: the connection the server sees went to the checked address.
      const error = await mysqlDialect
        .connect({ ...CONNECT, port })
        .catch((e: unknown) => toChannelError(e));
      expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
      expect(seen()).toBe(1);
    } finally {
      await stop(server);
    }
  });

  it('NFR-06 WP-708 AC1 mysql caps a read on the server with LIMIT and MAX_EXECUTION_TIME', () => {
    expect(mysqlCappedSelect('SELECT id FROM t -- note', 7, 30_000)).toBe(
      'SELECT /*+ MAX_EXECUTION_TIME(30000) */ * FROM (\nSELECT id FROM t -- note\n) AS spur_rows LIMIT 7',
    );
  });
});
