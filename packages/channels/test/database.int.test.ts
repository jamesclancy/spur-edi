import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry, SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import pg from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  createDatabaseOutboundAdapter,
  type DatabaseAdapterOptions,
  type DatabaseOutboundSettings,
  pgDialect,
  registerDatabaseChannel,
} from '../src/database/index.ts';
import { toChannelError } from '../src/errors.ts';
import { pollChannel } from '../src/poll.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { createChannelStateStore } from '../src/state.ts';
import { testChannel } from '../src/test-connection.ts';
import type { OutgoingFile } from '../src/types.ts';
import { createReferenceSink, createStaticSecretStore, readAll } from '../testing/index.ts';
import { captureLogger, runId, TENANT } from './helpers.ts';
import { certificateFor } from './tls-cert.ts';

// DNS:localhost only, no IP:127.0.0.1: a pass proves the check uses the configured name.
const tlsCert = () => certificateFor('localhost', 'DNS:localhost');

// WP-707 against the `partnerdb` twin of docker/compose.yaml: the compose Postgres image with
// docker/postgres/init/20-partnerdb.sh and docker/postgres/partnerdb/seed.sql, on a random host
// port. A second container of the same image serves TLS with a throwaway self-signed certificate.

const dockerDir = fileURLToPath(new URL('../../../docker/', import.meta.url));
const PARTNER_PASSWORD = `pw-${randomBytes(12).toString('hex')}`;
const SUPERUSER_PASSWORD = `su-${randomBytes(12).toString('hex')}`;
const APP_PASSWORD = `app-${randomBytes(12).toString('hex')}`;
const REF = 'channel/partnerdb';
const OFF = { destinations: { enforce: false, allowedNetworks: [] } } as const;
// Runtime `aws` for the twin: the policy is on, and loopback is let through as an operator's
// allowed network, so the TLS rule can be checked against a container (REQ-SEC-004).
const AWS_LOOPBACK = {
  destinations: { enforce: true, allowedNetworks: ['127.0.0.0/8', '::1/128'] },
} as const;

function composePostgresImage(): string {
  const compose = parse(readFileSync(`${dockerDir}compose.yaml`, 'utf8')) as {
    services?: { postgres?: { image?: unknown } };
  };
  const image = compose.services?.postgres?.image;
  if (typeof image !== 'string') throw new Error('docker/compose.yaml has no postgres image');
  return image;
}

const ready = () => Wait.forLogMessage(/database system is ready to accept connections/, 2);

let twin: StartedTestContainer;
let tlsServer: StartedTestContainer;
let host = '';
let port = 0;
let admin: pg.Client;

beforeAll(async () => {
  const image = composePostgresImage();
  const cert = tlsCert();
  [twin, tlsServer] = await Promise.all([
    new GenericContainer(image)
      .withEnvironment({
        POSTGRES_PASSWORD: SUPERUSER_PASSWORD,
        SPUR_PARTNERDB_PASSWORD: PARTNER_PASSWORD,
        SPUR_DB_OWNER_PASSWORD: SUPERUSER_PASSWORD,
        SPUR_DB_APP_PASSWORD: APP_PASSWORD,
      })
      .withCopyFilesToContainer([
        {
          source: `${dockerDir}postgres/init/10-spur-roles.sh`,
          target: '/docker-entrypoint-initdb.d/10-spur-roles.sh',
          mode: 0o755,
        },
        {
          source: `${dockerDir}postgres/init/20-partnerdb.sh`,
          target: '/docker-entrypoint-initdb.d/20-partnerdb.sh',
          mode: 0o755,
        },
        { source: `${dockerDir}postgres/partnerdb/seed.sql`, target: '/spur-partnerdb/seed.sql' },
      ])
      .withExposedPorts(5432)
      .withWaitStrategy(ready())
      .start(),
    new GenericContainer(image)
      .withEnvironment({ POSTGRES_PASSWORD: SUPERUSER_PASSWORD })
      .withCopyContentToContainer([
        { content: cert.cert, target: '/certs/server.crt' },
        { content: cert.key, target: '/certs/server.key' },
      ])
      .withEntrypoint(['sh', '-c'])
      .withCommand([
        'cp /certs/server.* /tmp/ && chown postgres /tmp/server.* && chmod 600 /tmp/server.key && ' +
          'exec docker-entrypoint.sh postgres -c ssl=on ' +
          '-c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key',
      ])
      .withExposedPorts(5432)
      .withWaitStrategy(ready())
      .start(),
  ]);
  host = twin.getHost() === 'localhost' ? '127.0.0.1' : twin.getHost();
  port = twin.getMappedPort(5432);
  admin = new pg.Client({
    host,
    port,
    database: 'partnerdb',
    user: 'partner',
    password: PARTNER_PASSWORD,
  });
  await admin.connect();
});

afterAll(async () => {
  await admin?.end();
  await Promise.all([twin?.stop(), tlsServer?.stop()]);
});

beforeEach(async () => {
  await admin.query('TRUNCATE orders_out, orders_in RESTART IDENTITY');
});

const conn = () => ({ host, port, database: 'partnerdb', user: 'partner', tls: false });
const IN = () => ({
  ...conn(),
  query:
    'SELECT id, order_no, amount, quantity, rush, created_at FROM orders_out ' +
    'WHERE id > COALESCE(:watermark::bigint, 0) ORDER BY id',
  watermarkColumn: 'id',
});
const OUT = () => ({ ...conn(), table: 'orders_in' });

const channel = (direction: 'in' | 'out', settings: Record<string, unknown>): CompiledChannel => ({
  id: '0190a8f0-0000-7000-8000-0000000000d7',
  code: `PARTNERDB-${direction.toUpperCase()}`,
  name: 'Partner database',
  direction,
  type: 'database',
  settings: settings as CompiledChannel['settings'],
  secretRef: REF,
  timezone: 'UTC',
  archive: false,
});

async function addOrders(count: number, from = 1): Promise<void> {
  for (let i = from; i < from + count; i++) {
    await admin.query(
      'INSERT INTO orders_out (order_no, amount, quantity, created_at) VALUES ($1, $2, $3, $4)',
      [`PO-${i}`, `${i}.50`, i, '2026-06-01T08:00:00.123456Z'],
    );
  }
}

function setup(options: Partial<DatabaseAdapterOptions> = {}, password = PARTNER_PASSWORD) {
  const clock = new TestClock('2026-06-01T10:00:00.000Z');
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerDatabaseChannel(registry, { ...OFF, ...options });
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const sink = createReferenceSink({ blobs, tracking, clock });
  const secrets = createStaticSecretStore({ [REF]: { password } });
  const state = createChannelStateStore(tracking, clock, TENANT);
  const logger = captureLogger();
  let run = 0;
  const poll = (settings: Record<string, unknown>) =>
    pollChannel(channel('in', settings), {
      tenantId: TENANT,
      registry,
      secrets,
      state,
      sink,
      clock,
      logger,
      runId: runId(++run),
    });
  const stored = async (index: number) => {
    const record = sink.received[index];
    if (record === undefined) return undefined;
    const blob = await blobs.get(record.blobKey);
    return JSON.parse(new TextDecoder().decode(await readAll(blob))) as {
      rows: Record<string, unknown>[];
    };
  };
  const test = (direction: 'in' | 'out', settings: Record<string, unknown>) =>
    testChannel(channel(direction, settings), { registry, secrets, clock, logger });
  return { clock, registry, sink, logger, poll, stored, test, secrets };
}

function jsonFile(rows: unknown[]): OutgoingFile {
  const bytes = new TextEncoder().encode(JSON.stringify({ rows }));
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a7',
    filename: 'orders.json',
    size: bytes.length,
    sha256: '0'.repeat(64),
    open: async () => Readable.from([bytes]),
  };
}

async function send(rows: unknown[], settings: Record<string, unknown> = OUT()) {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerDatabaseChannel(registry, OFF);
  const parsed = registry.parseSettings('database', 'out', settings) as DatabaseOutboundSettings;
  const adapter = createDatabaseOutboundAdapter(OFF);
  const ctx = {
    tenantId: TENANT,
    channel: channel('out', settings),
    runId: runId(1),
    clock: new TestClock('2026-06-01T10:00:00.000Z'),
    logger: captureLogger(),
    signal: new AbortController().signal,
  };
  return adapter.send(ctx, jsonFile(rows), parsed, { password: PARTNER_PASSWORD });
}

/** A loopback port with nothing listening. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: free } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return free;
}

describe('WP-707 database channel against the partnerdb twin', () => {
  it('Q-745 REQ-CH-002 WP-707 AC1 the watermark poll reads only rows above the last watermark', async () => {
    await addOrders(2);
    const s = setup();
    expect(await s.poll(IN())).toMatchObject({ received: 1, failed: 0 });
    expect(await s.stored(0)).toEqual({
      rows: [
        {
          id: '1',
          order_no: 'PO-1',
          amount: '1.50',
          quantity: 1,
          rush: false,
          created_at: '2026-06-01T08:00:00.123456+00:00',
        },
        expect.objectContaining({ id: '2', amount: '2.50', quantity: 2 }),
      ],
    });
    await addOrders(1, 3);
    s.clock.advance(60_000);
    await s.poll(IN());
    expect((await s.stored(1))?.rows.map((r) => r.id)).toEqual(['3']);
    s.clock.advance(60_000);
    expect(await s.poll(IN())).toMatchObject({ received: 0, failed: 0 });
  });

  it('REQ-CH-002 NFR-08 WP-707 AC2 rows are marked only after the store commits', async () => {
    await addOrders(3);
    const s = setup();
    const settings = {
      ...conn(),
      query: 'SELECT id, order_no FROM orders_out WHERE NOT exported ORDER BY id',
      postAction: 'update',
      update: 'UPDATE orders_out SET exported = true WHERE id = :id::bigint',
    };
    s.sink.failNext = new SpurError('INTERNAL', 'store down');
    expect(await s.poll(settings)).toMatchObject({ received: 0, failed: 1 });
    const unmarked = await admin.query('SELECT count(*)::int AS n FROM orders_out WHERE exported');
    expect(unmarked.rows[0].n).toBe(0);
    s.clock.advance(60_000);
    expect(await s.poll(settings)).toMatchObject({ received: 1, failed: 0 });
    expect((await s.stored(0))?.rows).toHaveLength(3);
    const marked = await admin.query('SELECT count(*)::int AS n FROM orders_out WHERE exported');
    expect(marked.rows[0].n).toBe(3);
  });

  it('NFR-06 WP-707 AC3 a poll stores maxRows rows and leaves the rest for the next poll', async () => {
    await addOrders(5);
    const s = setup();
    await s.poll({ ...IN(), maxRows: 2 });
    expect((await s.stored(0))?.rows.map((r) => r.id)).toEqual(['1', '2']);
    s.clock.advance(60_000);
    await s.poll({ ...IN(), maxRows: 2 });
    expect((await s.stored(1))?.rows.map((r) => r.id)).toEqual(['3', '4']);
  });

  it('NFR-06 WP-707 AC3 a document stops before the file size cap', async () => {
    await addOrders(4);
    const s = setup({ maxDocumentBytes: 300 });
    await s.poll(IN());
    const first = await s.stored(0);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(300);
    expect(first?.rows.length).toBeLessThan(4);
    s.clock.advance(60_000);
    await s.poll(IN());
    expect((await s.stored(1))?.rows[0]?.id).toBe(String((first?.rows.length ?? 0) + 1));
  });

  it('Q-745 point 4 WP-707 AC4 1,000 rows in one transaction; a violation on row 500 writes nothing', async () => {
    const rows = Array.from({ length: 1_000 }, (_, i) => ({
      id: i + 1,
      order_no: `PO-${i + 1}`,
      amount: '10.00',
    }));
    await send(rows);
    const count = await admin.query('SELECT count(*)::int AS n FROM orders_in');
    expect(count.rows[0].n).toBe(1_000);
    await admin.query('TRUNCATE orders_in');
    const clash = rows.map((r, i) => (i === 499 ? { ...r, order_no: 'PO-1' } : r));
    const error = await send(clash).catch((e: unknown) => toChannelError(e));
    expect(error).toMatchObject({ code: 'CHANNEL_REJECTED' });
    const none = await admin.query('SELECT count(*)::int AS n FROM orders_in');
    expect(none.rows[0].n).toBe(0);
  });

  it('Q-745 point 4 WP-707 AC4 upsert by key columns updates existing rows', async () => {
    await admin.query("INSERT INTO orders_in (id, order_no, note) VALUES (1, 'PO-1', 'old')");
    const settings = {
      ...OUT(),
      columns: [
        { field: 'id', column: 'id' },
        { field: 'orderNo', column: 'order_no' },
        { field: 'remark', column: 'note' },
      ],
      mode: 'upsert',
      keyColumns: ['id'],
    };
    await send(
      [
        { id: 1, orderNo: 'PO-1', remark: 'new' },
        { id: 2, orderNo: 'PO-2', remark: null },
      ],
      settings,
    );
    const rows = await admin.query('SELECT id::int, order_no, note FROM orders_in ORDER BY id');
    expect(rows.rows).toEqual([
      { id: 1, order_no: 'PO-1', note: 'new' },
      { id: 2, order_no: 'PO-2', note: null },
    ]);
  });

  it('Q-745 point 5 WP-707 AC5 a value with a quote and a semicolon is stored literally', async () => {
    const nasty = "x'); DROP TABLE orders_in; --";
    await send([{ id: 7, order_no: 'PO-7', note: nasty }]);
    const rows = await admin.query('SELECT note FROM orders_in WHERE id = 7');
    expect(rows.rows[0].note).toBe(nasty);
  });

  it('REQ-SEC-012 REQ-CH-013 WP-707 AC6 under aws the loopback twin is refused before connecting; local allows it', async () => {
    const aws = setup({ destinations: { enforce: true, allowedNetworks: [] } });
    // A name that resolves to loopback passes the save-time check; the connect-time one refuses it.
    const named = { ...IN(), host: 'localhost', tls: true };
    expect(await aws.poll(named)).toMatchObject({ errorCode: 'CHANNEL_UNREACHABLE' });
    expect(await aws.test('in', named)).toMatchObject({
      ok: false,
      errorCode: 'CHANNEL_UNREACHABLE',
    });
    expect(await setup().test('in', IN())).toMatchObject({ ok: true });
  });

  it('REQ-SEC-004 WP-707 AC7 under aws a server without TLS, or an unverified certificate, is CHANNEL_AUTH', async () => {
    const s = setup(AWS_LOOPBACK);
    expect(await s.test('in', { ...IN(), tls: true })).toMatchObject({
      ok: false,
      errorCode: 'CHANNEL_AUTH',
    });
    const tlsTable = {
      host: 'localhost',
      port: tlsServer.getMappedPort(5432),
      database: 'postgres',
      user: 'postgres',
      table: 'pg_catalog.pg_database',
    };
    const strict = setup(AWS_LOOPBACK, SUPERUSER_PASSWORD);
    expect(await strict.test('out', tlsTable)).toMatchObject({
      ok: false,
      errorCode: 'CHANNEL_AUTH',
    });
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerDatabaseChannel(registry, AWS_LOOPBACK);
    const pinned = await testChannel(channel('out', tlsTable), {
      registry,
      secrets: createStaticSecretStore({
        [REF]: { password: SUPERUSER_PASSWORD, caCert: tlsCert().cert },
      }),
      clock: new TestClock('2026-06-01T10:00:00.000Z'),
    });
    expect(pinned).toMatchObject({ ok: true, errorCode: null });
  });

  it('REQ-CH-005 WP-707 AC8 testChannel reports latency and typed errors', async () => {
    const good = setup();
    const ok = await good.test('in', IN());
    expect(ok).toMatchObject({ ok: true, errorCode: null });
    expect(typeof ok.latencyMs).toBe('number');
    expect(await good.test('out', OUT())).toMatchObject({ ok: true });
    expect(await good.test('out', { ...OUT(), table: 'no_such_table' })).toMatchObject({
      ok: false,
      errorCode: 'CHANNEL_REJECTED',
    });
    expect(await good.test('in', { ...IN(), port: await closedPort() })).toMatchObject({
      ok: false,
      errorCode: 'CHANNEL_UNREACHABLE',
    });
    const wrong = setup({}, 'not-the-password');
    expect(await wrong.test('in', IN())).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
  });

  it('REQ-CH-004 REQ-SEC-003 WP-707 AC9 the password appears in no log line or answer', async () => {
    await addOrders(1);
    const s = setup();
    const answers = [await s.poll(IN()), await s.test('in', IN())];
    const wrong = setup({}, `${PARTNER_PASSWORD}x`);
    answers.push(await wrong.poll(IN()), await wrong.test('in', IN()));
    const text = JSON.stringify([answers, s.logger.lines, wrong.logger.lines]);
    expect(text).not.toContain(PARTNER_PASSWORD);
    expect(text).toContain('CHANNEL_AUTH');
  });
});

/** A TCP proxy to the twin that can stop forwarding: the server then never answers. */
async function startFreezeProxy(upstreamPort: number) {
  const sockets = new Set<Socket>();
  let frozen = false;
  const server = createServer((client) => {
    const upstream = createConnection({ host, port: upstreamPort });
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('error', () => undefined);
    }
    client.on('data', (chunk: Buffer) => {
      if (!frozen) upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (!frozen) client.write(chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as { port: number }).port,
    freeze: () => {
      frozen = true;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// The reviewer's bypass, run below the settings check, straight through the pg dialect.
const BYPASS =
  "select E'\\'' as a) q; commit; create table pwned(x int); select * from (select 1 as b --'";

describe('WP-707 review fixes against the partnerdb twin', () => {
  it('REQ-DB-001 WP-707 the partner role cannot connect to the configuration database', async () => {
    const as = (user: string, password: string) =>
      new pg.Client({ host, port, database: 'spur', user, password });
    const partner = as('partner', PARTNER_PASSWORD);
    await expect(partner.connect()).rejects.toMatchObject({ code: '42501' });
    await partner.end().catch(() => undefined);
    const app = as('spur_app', APP_PASSWORD);
    await app.connect();
    await app.end();
  });

  const connectTwin = (
    overrides: { port?: number; statementTimeoutMs?: number; signal?: AbortSignal } = {},
  ) =>
    pgDialect.connect({
      host,
      servername: undefined,
      port: overrides.port ?? port,
      database: 'partnerdb',
      user: 'partner',
      password: PARTNER_PASSWORD,
      tls: false,
      connectTimeoutMs: 10_000,
      statementTimeoutMs: overrides.statementTimeoutMs ?? 30_000,
      ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
    });
  const pwned = async () =>
    (await admin.query("SELECT to_regclass('public.pwned') AS t")).rows[0].t as string | null;

  it('Q-745 point 5 WP-707 AC5 the bypass passes neither the settings nor the server', async () => {
    await admin.query('DROP TABLE IF EXISTS pwned');
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerDatabaseChannel(registry, OFF);
    const settings = {
      ...conn(),
      query: BYPASS,
      postAction: 'update',
      update: 'UPDATE orders_out SET exported = true WHERE id = :b',
    };
    expect(() => registry.parseSettings('database', 'in', settings)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    const session = await connectTwin();
    try {
      await session.begin({ readOnly: true });
      const select = await session
        .select(BYPASS, [], { maxRows: 10 })
        .catch((e: unknown) => toChannelError(e));
      expect(select).toMatchObject({ code: 'CHANNEL_REJECTED' });
      await session.rollback();
      const update = await session
        .execute(
          `UPDATE orders_out SET order_no = E'\\'' ; commit; create table pwned(x int); --'`,
          [],
        )
        .catch((e: unknown) => toChannelError(e));
      expect(update).toMatchObject({ code: 'CHANNEL_REJECTED' });
    } finally {
      await session.close();
    }
    expect(await pwned()).toBeNull();
  });

  it('NFR-08 WP-707 a server that stops answering fails the call within the deadline, and close is bounded', async () => {
    const proxy = await startFreezeProxy(port);
    try {
      const session = await connectTwin({ port: proxy.port, statementTimeoutMs: 1_000 });
      proxy.freeze();
      const started = performance.now();
      const error = await session
        .select('SELECT 1 AS a', [], { maxRows: 1 })
        .catch((e: unknown) => toChannelError(e));
      expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
      expect(performance.now() - started).toBeLessThan(15_000);
      const closing = performance.now();
      await session.close();
      expect(performance.now() - closing).toBeLessThan(10_000);
    } finally {
      await proxy.close();
    }
  });

  it('NFR-08 WP-707 a stopped poll ends a call to a server that stopped answering', async () => {
    const proxy = await startFreezeProxy(port);
    try {
      const stop = new AbortController();
      const session = await connectTwin({ port: proxy.port, signal: stop.signal });
      proxy.freeze();
      setTimeout(() => stop.abort(), 200);
      const started = performance.now();
      const error = await session
        .select('SELECT 1 AS a', [], { maxRows: 1 })
        .catch((e: unknown) => toChannelError(e));
      expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
      expect(performance.now() - started).toBeLessThan(5_000);
      await session.close();
    } finally {
      await proxy.close();
    }
  });

  it('REQ-CH-002 NFR-06 WP-707 AC3 rows tied on the last watermark at maxRows come in the next poll', async () => {
    for (const [no, at] of [
      ['PO-1', '2026-06-01T08:00:00Z'],
      ['PO-2', '2026-06-01T09:00:00Z'],
      ['PO-3', '2026-06-01T09:00:00Z'],
      ['PO-4', '2026-06-01T09:00:00Z'],
      ['PO-5', '2026-06-01T10:00:00Z'],
    ]) {
      await admin.query(
        'INSERT INTO orders_out (order_no, amount, quantity, created_at) VALUES ($1, 1, 1, $2)',
        [no, at],
      );
    }
    const settings = {
      ...conn(),
      query:
        'SELECT order_no, created_at FROM orders_out ' +
        "WHERE created_at > COALESCE(:watermark::timestamptz, '-infinity') " +
        'ORDER BY created_at, id',
      watermarkColumn: 'created_at',
      maxRows: 3,
    };
    const s = setup();
    const polls: string[][] = [];
    for (let i = 0; i < 3; i++) {
      await s.poll(settings);
      polls.push(((await s.stored(i))?.rows ?? []).map((r) => r.order_no as string));
      s.clock.advance(60_000);
    }
    expect(polls).toEqual([['PO-1'], ['PO-2', 'PO-3', 'PO-4'], ['PO-5']]);
  });

  it('REQ-CH-002 NFR-06 WP-707 AC3 rows tied at the size cap come in the next poll', async () => {
    await addOrders(1);
    for (let i = 2; i <= 4; i++) {
      await admin.query(
        "INSERT INTO orders_out (order_no, amount, quantity, created_at) VALUES ($1, 1, 1, '2026-06-02T00:00:00Z')",
        [`PO-${i}`],
      );
    }
    const settings = {
      ...conn(),
      query:
        'SELECT order_no, created_at FROM orders_out ' +
        "WHERE created_at > COALESCE(:watermark::timestamptz, '-infinity') ORDER BY created_at",
      watermarkColumn: 'created_at',
    };
    // Room for two rows: PO-1 and the first tied row. The tied row waits.
    const one = Buffer.byteLength(
      JSON.stringify({ order_no: 'PO-1', created_at: '2026-06-01T08:00:00.123456+00:00' }),
    );
    const s = setup({ maxDocumentBytes: 11 + 2 * one + 1 });
    await s.poll(settings);
    expect((await s.stored(0))?.rows.map((r) => r.order_no)).toEqual(['PO-1']);
    s.clock.advance(60_000);
    // Three tied rows do not fit one file: a typed failure, nothing skipped.
    expect(await s.poll(settings)).toMatchObject({ received: 0, errorCode: 'CONFIG_INVALID' });
    const big = setup({ maxDocumentBytes: 10_000 });
    await big.poll(settings);
    expect((await big.stored(0))?.rows.map((r) => r.order_no)).toEqual([
      'PO-1',
      'PO-2',
      'PO-3',
      'PO-4',
    ]);
  });
});
