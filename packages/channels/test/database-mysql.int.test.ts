import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import mysql from 'mysql2/promise';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { mysqlDialect, registerDatabaseChannel } from '../src/database/index.ts';
import { toChannelError } from '../src/errors.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { testChannel } from '../src/test-connection.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { databaseAdapterSuite, type OrderIn } from './database-suite.ts';
import { captureLogger } from './helpers.ts';
import { certificateFor } from './tls-cert.ts';

// WP-708 AC1 against the MySQL twin of docker/compose.yaml (integration profile): the compose
// image with docker/mysql/partnerdb/seed.sql, on a random host port, serving TLS with a
// throwaway certificate for DNS:localhost only, which the channel pins as its CA.

const dockerDir = fileURLToPath(new URL('../../../docker/', import.meta.url));
const PARTNER_PASSWORD = `pw-${randomBytes(12).toString('hex')}`;
const ROOT_PASSWORD = `root-${randomBytes(12).toString('hex')}`;
const cert = certificateFor('localhost', 'DNS:localhost');
const REF = 'channel/partnerdb';
const AWS_LOOPBACK = {
  destinations: { enforce: true, allowedNetworks: ['127.0.0.0/8', '::1/128'] },
} as const;

function composeMysqlImage(): string {
  const compose = parse(readFileSync(`${dockerDir}compose.yaml`, 'utf8')) as {
    services?: { mysql?: { image?: unknown } };
  };
  const image = compose.services?.mysql?.image;
  if (typeof image !== 'string') throw new Error('docker/compose.yaml has no mysql image');
  return image;
}

let twin: StartedTestContainer;
let port = 0;
let admin: mysql.Connection;

beforeAll(async () => {
  twin = await new GenericContainer(composeMysqlImage())
    .withEnvironment({
      MYSQL_ROOT_PASSWORD: ROOT_PASSWORD,
      MYSQL_DATABASE: 'partnerdb',
      MYSQL_USER: 'partner',
      MYSQL_PASSWORD: PARTNER_PASSWORD,
    })
    .withCopyFilesToContainer([
      {
        source: `${dockerDir}mysql/partnerdb/seed.sql`,
        target: '/docker-entrypoint-initdb.d/20-partnerdb.sql',
      },
    ])
    .withCopyContentToContainer([
      { content: cert.cert, target: '/spur-certs/server.crt', mode: 0o644 },
      { content: cert.key, target: '/spur-certs/server.key', mode: 0o644 },
    ])
    .withCommand([
      '--ssl-cert=/spur-certs/server.crt',
      '--ssl-key=/spur-certs/server.key',
      '--ssl-ca=/spur-certs/server.crt',
    ])
    .withExposedPorts(3306)
    .withWaitStrategy(Wait.forLogMessage(/ready for connections.*port: 3306/))
    .withStartupTimeout(240_000)
    .start();
  port = twin.getMappedPort(3306);
  admin = await mysql.createConnection({
    host: 'localhost',
    port,
    user: 'root',
    password: ROOT_PASSWORD,
    database: 'partnerdb',
    ssl: { ca: cert.cert },
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
});

afterAll(async () => {
  await admin?.end();
  await twin?.stop();
});

const conn = () => ({ host: 'localhost', port, database: 'partnerdb', user: 'partner', tls: true });
const secrets = () => ({ password: PARTNER_PASSWORD, caCert: cert.cert });

databaseAdapterSuite({
  dialect: 'mysql',
  criterion: 'WP-708 AC1',
  options: () => ({}),
  secrets,
  conn,
  watermarkQuery:
    'SELECT id, order_no FROM orders_out WHERE id > COALESCE(:watermark, 0) ORDER BY id',
  unexportedQuery: 'SELECT id, order_no FROM orders_out WHERE NOT exported ORDER BY id',
  markUpdate: 'UPDATE orders_out SET exported = TRUE WHERE id = :id',
  reset: async () => {
    await admin.query('TRUNCATE TABLE orders_out');
    await admin.query('TRUNCATE TABLE orders_in');
  },
  addOrders: async (count, from = 1) => {
    for (let i = from; i < from + count; i++) {
      await admin.execute(
        'INSERT INTO orders_out (id, order_no, amount, quantity, created_at) VALUES (?, ?, ?, ?, ?)',
        [i, `PO-${i}`, `${i}.50`, i, '2026-06-01 08:00:00.123456'],
      );
    }
  },
  exportedCount: async () => {
    const [rows] = await admin.query('SELECT COUNT(*) AS n FROM orders_out WHERE exported');
    return Number((rows as { n: number }[])[0]?.n);
  },
  ordersIn: async () => {
    const [rows] = await admin.query('SELECT id, order_no, note FROM orders_in ORDER BY id');
    return (rows as OrderIn[]).map((r) => ({ ...r, id: String(r.id) }));
  },
  insertOrderIn: async (row) => {
    await admin.execute('INSERT INTO orders_in (id, order_no, note) VALUES (?, ?, ?)', [
      row.id,
      row.order_no,
      row.note,
    ]);
  },
});

const channel = (settings: Record<string, unknown>): CompiledChannel => ({
  id: '0190a8f0-0000-7000-8000-0000000000da',
  code: 'MYSQL-OUT',
  name: 'Partner MySQL',
  direction: 'out',
  type: 'database',
  settings: settings as CompiledChannel['settings'],
  secretRef: REF,
  timezone: 'UTC',
  archive: false,
});

async function probe(options: Record<string, unknown>, stored: Record<string, string>) {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerDatabaseChannel(registry, {
    destinations: { enforce: false, allowedNetworks: [] },
    ...options,
  });
  const logger = captureLogger();
  const result = await testChannel(channel({ ...conn(), dialect: 'mysql', table: 'orders_in' }), {
    registry,
    secrets: createStaticSecretStore({ [REF]: stored }),
    clock: new TestClock('2026-06-01T10:00:00.000Z'),
    logger,
  });
  return { result, logger };
}

describe('WP-708 mysql dialect against the MySQL twin', () => {
  it('WP-708 AC3 REQ-SEC-004 under aws an unverified certificate is CHANNEL_AUTH; the pinned CA connects', async () => {
    const unpinned = await probe(AWS_LOOPBACK, { password: PARTNER_PASSWORD });
    expect(unpinned.result).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    const pinned = await probe(AWS_LOOPBACK, secrets());
    expect(pinned.result).toMatchObject({ ok: true, errorCode: null });
  });

  it('WP-708 AC4 REQ-SEC-012 under aws the loopback twin is refused before connecting', async () => {
    const aws = await probe({ destinations: { enforce: true, allowedNetworks: [] } }, secrets());
    expect(aws.result).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
  });

  it('WP-708 REQ-CH-005 REQ-SEC-003 a wrong password is CHANNEL_AUTH and never logged', async () => {
    const wrong = await probe({}, { password: `${PARTNER_PASSWORD}x`, caCert: cert.cert });
    expect(wrong.result).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    expect(JSON.stringify([wrong.result, wrong.logger.lines])).not.toContain(PARTNER_PASSWORD);
  });

  const connectTwin = () =>
    mysqlDialect.connect({
      host: '127.0.0.1',
      servername: 'localhost',
      port,
      database: 'partnerdb',
      user: 'partner',
      password: PARTNER_PASSWORD,
      tls: { ca: cert.cert },
      connectTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
    });

  it('REQ-SEC-004 WP-708 AC3 a certificate for another name is CHANNEL_AUTH even with the pinned CA', async () => {
    const error = await mysqlDialect
      .connect({
        host: '127.0.0.1',
        servername: 'other.example.test',
        port,
        database: 'partnerdb',
        user: 'partner',
        password: PARTNER_PASSWORD,
        tls: { ca: cert.cert },
        connectTimeoutMs: 10_000,
        statementTimeoutMs: 30_000,
      })
      .catch((e: unknown) => toChannelError(e));
    expect(error).toMatchObject({ code: 'CHANNEL_AUTH' });
  });

  it('Q-745 point 2 WP-708 AC1 values come back as document values', async () => {
    await admin.query('TRUNCATE TABLE orders_out');
    await admin.execute(
      'INSERT INTO orders_out (order_no, amount, quantity, rush, created_at) VALUES (?, ?, ?, ?, ?)',
      ['PO-1', '1.50', 1, true, '2026-06-01 08:00:00.123456'],
    );
    const session = await connectTwin();
    try {
      const rows = await session.select(
        'SELECT id, order_no, amount, quantity, rush, created_at, CAST(NULL AS CHAR) AS gone, ' +
          "TIMESTAMP('2026-06-01 08:00:00') AS stamp FROM orders_out",
        [],
        { maxRows: 10 },
      );
      expect(rows).toEqual([
        {
          id: '1',
          order_no: 'PO-1',
          amount: '1.50',
          quantity: 1,
          rush: 1,
          created_at: '2026-06-01T08:00:00.123456',
          gone: null,
          stamp: '2026-06-01T08:00:00',
        },
      ]);
    } finally {
      await session.close();
    }
  });

  it('Q-745 point 5 WP-708 AC1 a prepared statement never runs a second statement; reads are read-only', async () => {
    await admin.query('DROP TABLE IF EXISTS pwned');
    const session = await connectTwin();
    try {
      const two = await session
        .execute("UPDATE orders_out SET order_no = 'x'; CREATE TABLE pwned (x INT)", [])
        .catch((e: unknown) => toChannelError(e));
      expect(two).toMatchObject({ code: 'CHANNEL_REJECTED' });
      // `\'` is no escape under NO_BACKSLASH_ESCAPES: the string ends there, as the scanner reads it.
      const escaped = await session.select("SELECT 'a\\' AS v", [], { maxRows: 1 });
      expect(escaped).toEqual([{ v: 'a\\' }]);
      await session.begin({ readOnly: true });
      const write = await session
        .execute('INSERT INTO orders_in (id, order_no) VALUES (?, ?)', [1, 'PO-1'])
        .catch((e: unknown) => toChannelError(e));
      expect(write).toMatchObject({ code: 'CHANNEL_REJECTED' });
      await session.rollback();
    } finally {
      await session.close();
    }
    const [tables] = await admin.query("SHOW TABLES LIKE 'pwned'");
    expect(tables).toEqual([]);
  });
});
