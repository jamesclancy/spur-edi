import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry, isSpurError, SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import {
  createDatabaseOutboundAdapter,
  type DatabaseAdapterOptions,
  type DatabaseOutboundSettings,
  type DatabaseRow,
  pgDialect,
  pgFailure,
  registerDatabaseChannel,
  scanSql,
  toDatabaseValue,
} from '../src/database/index.ts';
import type { DestinationResolver } from '../src/destination/index.ts';
import { toChannelError } from '../src/errors.ts';
import { pollChannel } from '../src/poll.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { createChannelStateStore } from '../src/state.ts';
import { testChannel } from '../src/test-connection.ts';
import type { OutgoingFile } from '../src/types.ts';
import { createReferenceSink, createStaticSecretStore, readAll } from '../testing/index.ts';
import { createFakeDialect } from './database-fake.ts';
import { captureLogger, runId, TENANT } from './helpers.ts';

const PASSWORD = 'db-secret-password';
const REF = 'channel/db';
const IN_SETTINGS = {
  host: 'partner-db.example.test',
  database: 'partnerdb',
  user: 'spur',
  query: 'SELECT id, order_no FROM orders WHERE id > COALESCE(:watermark::bigint, 0) ORDER BY id',
  watermarkColumn: 'id',
};
const OUT_SETTINGS = {
  host: 'partner-db.example.test',
  database: 'partnerdb',
  user: 'spur',
  table: 'public.orders_in',
};

const channel = (direction: 'in' | 'out', settings: Record<string, unknown>): CompiledChannel => ({
  id: '0190a8f0-0000-7000-8000-0000000000d1',
  code: `DB-${direction.toUpperCase()}`,
  name: 'Partner database',
  direction,
  type: 'database',
  settings: settings as CompiledChannel['settings'],
  secretRef: REF,
  timezone: 'UTC',
  archive: false,
});

const order = (id: number) => ({ id: String(id), order_no: `PO-${id}` });

function setup(
  rows: DatabaseRow[] = [order(1), order(2), order(3)],
  options: Partial<DatabaseAdapterOptions> = {},
) {
  const fake = createFakeDialect(rows);
  const clock = new TestClock('2026-06-01T10:00:00.000Z');
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerDatabaseChannel(registry, {
    destinations: { enforce: false, allowedNetworks: [] },
    dialects: { postgres: fake.dialect },
    ...options,
  });
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const sink = createReferenceSink({ blobs, tracking, clock });
  const secrets = createStaticSecretStore({ [REF]: { password: PASSWORD } });
  const state = createChannelStateStore(tracking, clock, TENANT);
  const logger = captureLogger();
  let run = 0;
  const poll = (settings: Record<string, unknown> = IN_SETTINGS) =>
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
    return JSON.parse(new TextDecoder().decode(await readAll(blob))) as { rows: unknown[] };
  };
  return { fake, clock, registry, sink, secrets, logger, poll, stored };
}

function jsonFile(rows: unknown[]): OutgoingFile {
  const bytes = new TextEncoder().encode(JSON.stringify({ rows }));
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a1',
    filename: 'out.json',
    size: bytes.length,
    sha256: '0'.repeat(64),
    open: async () => (await import('node:stream')).Readable.from([bytes]),
  };
}

const sendCtx = (clock = new TestClock('2026-06-01T10:00:00.000Z')) => ({
  tenantId: TENANT,
  channel: channel('out', OUT_SETTINGS),
  runId: runId(1),
  clock,
  logger: captureLogger(),
  signal: new AbortController().signal,
});

function settingsIssue(
  registry: ReturnType<typeof setup>['registry'],
  direction: 'in' | 'out',
  settings: unknown,
): string {
  try {
    registry.parseSettings('database', direction, settings);
  } catch (error) {
    if (isSpurError(error)) {
      expect(error.code).toBe('CONFIG_INVALID');
      return JSON.stringify(error.details);
    }
    throw error;
  }
  throw new Error('settings were accepted');
}

describe('WP-707 database settings (Q-745 points 1, 4, 5)', () => {
  it('REQ-CH-004 Q-745 the secret fields are password and an optional caCert', () => {
    const { registry } = setup();
    expect(registry.types()).toContainEqual({ type: 'database', directions: ['in', 'out'] });
    expect(registry.secretFields('database')).toEqual([
      expect.objectContaining({ name: 'password', required: true }),
      expect.objectContaining({ name: 'caCert', required: false }),
    ]);
    expect(registry.parseSettings('database', 'in', IN_SETTINGS)).toMatchObject({
      dialect: 'postgres',
      tls: true,
      maxRows: 10_000,
      postAction: 'none',
      statementTimeoutMs: 30_000,
    });
  });

  it.each([
    ['out', { ...OUT_SETTINGS, table: 'orders; drop table x' }, 'table'],
    ['out', { ...OUT_SETTINGS, table: 'a.b.c' }, 'table'],
    ['out', { ...OUT_SETTINGS, columns: [{ field: 'x', column: 'bad"col' }] }, 'column'],
    ['out', { ...OUT_SETTINGS, mode: 'upsert', keyColumns: ['id-x'] }, 'keyColumns'],
    ['in', { ...IN_SETTINGS, watermarkColumn: '1id' }, 'watermarkColumn'],
  ] as const)(
    'REQ-CH-013 WP-707 AC5 a bad identifier is refused at save (%s, %j)',
    (dir, settings, field) => {
      expect(settingsIssue(setup().registry, dir, settings)).toContain(field);
    },
  );

  it.each([
    [{ ...IN_SETTINGS, query: 'DELETE FROM orders' }, 'query'],
    [{ ...IN_SETTINGS, query: 'SELECT 1; DROP TABLE orders' }, 'query'],
    [{ ...IN_SETTINGS, query: 'SELECT id FROM orders' }, 'query'],
    [{ ...IN_SETTINGS, query: 'SELECT id FROM o WHERE id > :watermark AND x = :other' }, 'query'],
    [{ host: 'db.example.test', database: 'd', user: 'u', query: 'SELECT 1' }, 'watermarkColumn'],
    [{ ...IN_SETTINGS, postAction: 'update' }, 'update'],
    [{ ...IN_SETTINGS, postAction: 'update', update: 'DELETE FROM orders' }, 'update'],
    [{ ...IN_SETTINGS, host: 'postgres://spur:pw@db.example.test/partnerdb' }, 'host'],
    [{ ...IN_SETTINGS, password: 'x' }, 'password'],
  ])('Q-745 WP-707 AC5 inbound settings %j are refused naming %s', (settings, field) => {
    expect(settingsIssue(setup().registry, 'in', settings)).toContain(field);
  });

  it('Q-745 WP-707 AC5 upsert needs key columns among the mapped columns', () => {
    const { registry } = setup();
    expect(settingsIssue(registry, 'out', { ...OUT_SETTINGS, mode: 'upsert' })).toContain(
      'keyColumns',
    );
    const mapped = { ...OUT_SETTINGS, columns: [{ field: 'orderNo', column: 'order_no' }] };
    expect(
      settingsIssue(registry, 'out', { ...mapped, mode: 'upsert', keyColumns: ['id'] }),
    ).toContain('keyColumns');
    expect(
      registry.parseSettings('database', 'out', {
        ...mapped,
        mode: 'upsert',
        keyColumns: ['order_no'],
      }),
    ).toMatchObject({ mode: 'upsert' });
  });

  it('REQ-SEC-004 WP-707 AC7 with TLS required, tls false is refused at save', () => {
    const { registry } = setup(undefined, { requireTls: true });
    expect(settingsIssue(registry, 'in', { ...IN_SETTINGS, tls: false })).toContain('tls');
  });

  it('Q-745 point 5 named parameters skip casts, strings, identifiers and comments', () => {
    const scan = scanSql(
      `SELECT ':no', "a:b", x::int FROM t -- :c\n WHERE id > :watermark /* :d; */ AND y = :watermark`,
    );
    expect(scan.names).toEqual(['watermark', 'watermark']);
    expect(scan.semicolon).toBe(false);
    expect(scan.firstWord).toBe('select');
    expect(scanSql("SELECT ';'").semicolon).toBe(false);
    expect(scanSql('SELECT 1;').semicolon).toBe(true);
  });
});

describe('WP-707 inbound database adapter', () => {
  it('Q-745 REQ-CH-002 WP-707 AC1 one JSON file per poll, the watermark kept after the store', async () => {
    const s = setup();
    const first = await s.poll();
    expect(first).toMatchObject({ received: 1, failed: 0 });
    expect(await s.stored(0)).toEqual({ rows: [order(1), order(2), order(3)] });
    expect(s.sink.received[0]?.filename).toMatch(/^rows-\d{8}T\d{9}Z\.json$/);
    expect(s.fake.state.selects[0]?.params).toEqual([null]);
    expect(s.fake.state.readOnly).toEqual([true]);
    s.fake.state.rows.push(order(4));
    s.clock.advance(60_000);
    await s.poll();
    expect(s.fake.state.selects[1]?.params).toEqual(['3']);
    expect(await s.stored(1)).toEqual({ rows: [order(4)] });
    s.clock.advance(60_000);
    expect(await s.poll()).toMatchObject({ received: 0, failed: 0 });
  });

  it('REQ-CH-002 NFR-08 WP-707 AC2 the update runs only after the store commits', async () => {
    const s = setup();
    const { watermarkColumn: _, ...connection } = IN_SETTINGS;
    const settings = {
      ...connection,
      query: 'SELECT id, order_no FROM orders WHERE exported = false ORDER BY id',
      postAction: 'update',
      update: 'UPDATE orders SET exported = true WHERE id = :id',
    };
    s.sink.failNext = new SpurError('INTERNAL', 'store down');
    expect(await s.poll(settings)).toMatchObject({ received: 0, failed: 1 });
    expect(s.fake.state.committed).toEqual([]);
    s.clock.advance(60_000);
    expect(await s.poll(settings)).toMatchObject({ received: 1, failed: 0 });
    expect(await s.stored(0)).toEqual({ rows: [order(1), order(2), order(3)] });
    expect(s.fake.state.committed).toEqual(
      ['1', '2', '3'].map((id) => ({
        sql: 'UPDATE orders SET exported = true WHERE id = $1',
        params: [id],
      })),
    );
  });

  it('NFR-06 WP-707 AC3 at most maxRows rows, the rest wait for the next poll', async () => {
    const s = setup([1, 2, 3, 4, 5].map(order));
    await s.poll({ ...IN_SETTINGS, maxRows: 2 });
    expect(s.fake.state.selects[0]?.maxRows).toBe(3);
    expect(await s.stored(0)).toEqual({ rows: [order(1), order(2)] });
    s.clock.advance(60_000);
    await s.poll({ ...IN_SETTINGS, maxRows: 2 });
    expect(await s.stored(1)).toEqual({ rows: [order(3), order(4)] });
  });

  it('NFR-06 WP-707 AC3 a document stops before the file size cap', async () => {
    const rows = [1, 2, 3, 4].map(order);
    const two = Buffer.byteLength(JSON.stringify({ rows: rows.slice(0, 2) }));
    const s = setup(rows, { maxDocumentBytes: two + 5 });
    await s.poll();
    expect(await s.stored(0)).toEqual({ rows: rows.slice(0, 2) });
    expect(s.sink.received).toHaveLength(1);
    s.clock.advance(60_000);
    await s.poll();
    expect(await s.stored(1)).toEqual({ rows: rows.slice(2) });
  });

  it('NFR-06 WP-707 AC3 one row above the cap fails the poll with FILE_TOO_LARGE', async () => {
    const s = setup([order(1)], { maxDocumentBytes: 10 });
    expect(await s.poll()).toMatchObject({ received: 0, errorCode: 'FILE_TOO_LARGE' });
  });

  it('Q-745 point 2 column values become strings, numbers, booleans or null', () => {
    expect(toDatabaseValue(new Date('2026-01-02T03:04:05.678Z'))).toBe('2026-01-02T03:04:05.678Z');
    expect(toDatabaseValue(12n)).toBe('12');
    expect(toDatabaseValue(Buffer.from('hi'))).toBe('aGk=');
    expect(toDatabaseValue({ a: 1 })).toBe('{"a":1}');
    expect(toDatabaseValue(Number.NaN)).toBe('NaN');
    expect(toDatabaseValue(undefined)).toBeNull();
    expect([toDatabaseValue('x'), toDatabaseValue(1.5), toDatabaseValue(true)]).toEqual([
      'x',
      1.5,
      true,
    ]);
  });
});

describe('WP-707 outbound database adapter', () => {
  const adapter = (fake: ReturnType<typeof createFakeDialect>) =>
    createDatabaseOutboundAdapter({
      destinations: { enforce: false, allowedNetworks: [] },
      dialects: { postgres: fake.dialect },
    });
  const parsed = (settings: Record<string, unknown>) =>
    setup().registry.parseSettings('database', 'out', settings) as DatabaseOutboundSettings;

  it('Q-745 point 4 WP-707 AC4 all rows are written in one transaction', async () => {
    const fake = createFakeDialect();
    const rows = Array.from({ length: 1_000 }, (_, i) => ({ id: i + 1, order_no: `PO-${i}` }));
    const receipt = await adapter(fake).send(sendCtx(), jsonFile(rows), parsed(OUT_SETTINGS), {
      password: PASSWORD,
    });
    expect(receipt).toMatchObject({ remoteName: 'public.orders_in' });
    expect(fake.state.committed).toHaveLength(1_000);
    expect(fake.state.committed[0]).toEqual({
      sql: 'INSERT INTO "public"."orders_in" ("id", "order_no") VALUES ($1, $2)',
      params: [1, 'PO-0'],
    });
    expect(fake.state.readOnly).toEqual([false]);
  });

  it('REQ-CH-002 WP-707 AC4 a failure on row 500 writes nothing: CHANNEL_REJECTED', async () => {
    const fake = createFakeDialect();
    fake.state.failAt = 500;
    const rows = Array.from({ length: 1_000 }, (_, i) => ({ id: i + 1 }));
    const error = await adapter(fake)
      .send(sendCtx(), jsonFile(rows), parsed(OUT_SETTINGS), { password: PASSWORD })
      .catch((e: unknown) => toChannelError(e));
    expect(error).toMatchObject({ code: 'CHANNEL_REJECTED' });
    expect(fake.state.committed).toEqual([]);
    expect(fake.state.rolledBack).toBe(1);
  });

  it('Q-745 point 4 WP-707 AC4 the column map and upsert by key columns', async () => {
    const fake = createFakeDialect();
    const settings = parsed({
      ...OUT_SETTINGS,
      columns: [
        { field: 'orderNo', column: 'order_no' },
        { field: 'qty', column: 'quantity' },
      ],
      mode: 'upsert',
      keyColumns: ['order_no'],
    });
    await adapter(fake).send(sendCtx(), jsonFile([{ orderNo: 'PO-1', qty: 2, x: 1 }]), settings, {
      password: PASSWORD,
    });
    expect(fake.state.committed).toEqual([
      {
        sql:
          'INSERT INTO "public"."orders_in" ("order_no", "quantity") VALUES ($1, $2) ' +
          'ON CONFLICT ("order_no") DO UPDATE SET "quantity" = EXCLUDED."quantity"',
        params: ['PO-1', 2],
      },
    ]);
  });

  it.each([
    ['not json', '{'],
    ['no rows array', '{"x":1}'],
    ['a nested value', '{"rows":[{"a":{"b":1}}]}'],
    ['a bad column name', '{"rows":[{"a;b":1}]}'],
  ])('Q-745 point 4 a document with %s is CHANNEL_REJECTED and writes nothing', async (_, text) => {
    const fake = createFakeDialect();
    const bytes = new TextEncoder().encode(text);
    const file = {
      ...jsonFile([]),
      size: bytes.length,
      open: async () => (await import('node:stream')).Readable.from([bytes]),
    };
    const error = await adapter(fake)
      .send(sendCtx(), file, parsed(OUT_SETTINGS), { password: PASSWORD })
      .catch((e: unknown) => toChannelError(e));
    expect(error).toMatchObject({ code: 'CHANNEL_REJECTED' });
    expect(fake.state.connects).toEqual([]);
  });

  it('Q-745 point 5 WP-707 AC5 the pg dialect quotes identifiers and builds parameters', () => {
    expect(pgDialect.quoteIdentifier('public.orders')).toBe('"public"."orders"');
    expect(pgDialect.placeholder(3)).toBe('$3');
    expect(pgDialect.insertStatement('t', ['a', 'b'], ['a', 'b'])).toBe(
      'INSERT INTO "t" ("a", "b") VALUES ($1, $2) ON CONFLICT ("a", "b") DO NOTHING',
    );
  });
});

describe('WP-707 destinations, TLS and connection tests', () => {
  const privateResolver: DestinationResolver = async () => [{ address: '10.1.2.3', family: 4 }];
  const aws = {
    destinations: { enforce: true, allowedNetworks: [] },
    resolve: privateResolver,
  };

  it('REQ-SEC-012 REQ-CH-013 WP-707 AC6 under aws a private address is refused before connecting', async () => {
    const s = setup(undefined, aws);
    expect(await s.poll()).toMatchObject({ errorCode: 'CHANNEL_UNREACHABLE' });
    const tested = await testChannel(channel('in', IN_SETTINGS), {
      registry: s.registry,
      secrets: s.secrets,
      clock: s.clock,
    });
    expect(tested).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
    const out = createDatabaseOutboundAdapter({ ...aws, dialects: { postgres: s.fake.dialect } });
    const settings = s.registry.parseSettings(
      'database',
      'out',
      OUT_SETTINGS,
    ) as DatabaseOutboundSettings;
    const error = await out
      .send(sendCtx(), jsonFile([{ id: 1 }]), settings, { password: PASSWORD })
      .catch((e: unknown) => toChannelError(e));
    expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
    expect(s.fake.state.connects).toEqual([]);
  });

  it('REQ-SEC-004 WP-707 AC7 the client verifies TLS against the configured host and pinned CA', async () => {
    const resolve: DestinationResolver = async () => [{ address: '93.184.216.34', family: 4 }];
    const s = setup(undefined, { destinations: { enforce: true, allowedNetworks: [] }, resolve });
    const secrets = createStaticSecretStore({ [REF]: { password: PASSWORD, caCert: 'PEM' } });
    await testChannel(channel('in', IN_SETTINGS), {
      registry: s.registry,
      secrets,
      clock: s.clock,
    });
    expect(s.fake.state.connects[0]).toMatchObject({
      host: '93.184.216.34',
      servername: 'partner-db.example.test',
      port: 5432,
      tls: { ca: 'PEM' },
    });
  });

  it('REQ-SEC-004 WP-707 AC7 a stored tls false fails with CHANNEL_AUTH when TLS is required', async () => {
    const s = setup(undefined, { requireTls: true });
    const out = createDatabaseOutboundAdapter({
      destinations: { enforce: false, allowedNetworks: [] },
      requireTls: true,
      dialects: { postgres: s.fake.dialect },
    });
    const settings = {
      ...(s.registry.parseSettings('database', 'out', OUT_SETTINGS) as DatabaseOutboundSettings),
      tls: false,
    };
    const error = await out
      .send(sendCtx(), jsonFile([{ id: 1 }]), settings, { password: PASSWORD })
      .catch((e: unknown) => toChannelError(e));
    expect(error).toMatchObject({ code: 'CHANNEL_AUTH' });
    expect(s.fake.state.connects).toEqual([]);
  });

  it('REQ-CH-005 WP-707 AC8 the inbound test runs the query with no rows; outbound probes the table', async () => {
    const s = setup();
    const result = await testChannel(channel('in', IN_SETTINGS), {
      registry: s.registry,
      secrets: s.secrets,
      clock: s.clock,
    });
    expect(result).toMatchObject({ ok: true, errorCode: null });
    expect(result.latencyMs).toBe(0);
    expect(s.fake.state.selects[0]).toMatchObject({ maxRows: 0, params: [null] });
    await testChannel(channel('out', OUT_SETTINGS), {
      registry: s.registry,
      secrets: s.secrets,
      clock: s.clock,
    });
    expect(s.fake.state.selects[1]).toMatchObject({
      sql: 'SELECT * FROM "public"."orders_in" WHERE 1 = 0',
      maxRows: 0,
    });
  });

  it.each([
    [{ code: '28P01' }, 'CHANNEL_AUTH'],
    [{ code: '28000' }, 'CHANNEL_AUTH'],
    [{ code: '42P01' }, 'CHANNEL_REJECTED'],
    [{ code: '23505' }, 'CHANNEL_REJECTED'],
    [{ code: '57014' }, 'CHANNEL_UNREACHABLE'],
    [{ code: '08006' }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'ECONNREFUSED' }, 'CHANNEL_UNREACHABLE'],
    [{ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 'CHANNEL_AUTH'],
    [{ message: 'The server does not support SSL connections' }, 'CHANNEL_AUTH'],
    [{ message: 'Connection terminated due to connection timeout' }, 'CHANNEL_UNREACHABLE'],
  ])('REQ-CH-005 WP-707 AC8 a pg failure %j maps to %s with a fixed message', (fields, code) => {
    const raw = Object.assign(new Error(`secret ${PASSWORD} Key (id)=(5)`), fields);
    const error = toChannelError(pgFailure(raw));
    expect(error.code).toBe(code);
    expect(JSON.stringify({ m: error.message, d: error.details })).not.toMatch(/secret|Key/);
  });

  it('REQ-CH-004 REQ-SEC-003 WP-707 AC9 the password is not in logs or errors', async () => {
    const s = setup();
    const wrong = createStaticSecretStore({ [REF]: { password: `${PASSWORD}-wrong` } });
    const tested = await testChannel(channel('in', IN_SETTINGS), {
      registry: s.registry,
      secrets: wrong,
      clock: s.clock,
      logger: s.logger,
    });
    expect(tested).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    await s.poll();
    const text = JSON.stringify([s.logger.lines, tested]);
    expect(text).not.toContain(PASSWORD);
    expect(text).toContain('channel.poll.done');
  });
});

// The reviewer's bypass: an `E'…'` escape string hides a quote from a scanner that does not
// know backslash escapes, so the `;` after it looks like part of a string.
const BYPASS =
  "select E'\\'' as a) q; commit; create table pwned(x int); select * from (select 1 as b --'";

describe('WP-707 review: one statement only (Q-745 point 5)', () => {
  it.each([
    ['the E-string bypass', BYPASS],
    [
      'the dollar-quote bypass',
      "select $$'$$ as a) q; commit; create table pwned(x int); select * from (select 1 as b --'",
    ],
    ['a dollar quote', 'SELECT $$x$$ AS a, id FROM t WHERE id > :watermark'],
    ['a tagged dollar quote', 'SELECT $q$x$q$ AS a, id FROM t WHERE id > :watermark'],
    ['an escape string', "SELECT e'x' AS a, id FROM t WHERE id > :watermark"],
    ['a positional parameter', 'SELECT id FROM t WHERE id > $1 AND id > :watermark'],
  ])('Q-745 point 5 WP-707 AC5 a query with %s is refused at save', (_, query) => {
    // Without :watermark the query runs with no parameter at all, as in the review.
    const { watermarkColumn: _w, ...connection } = IN_SETTINGS;
    const settings = query.includes(':watermark')
      ? { ...IN_SETTINGS, query }
      : { ...connection, query, postAction: 'update', update: 'UPDATE o SET x = 1 WHERE id = :a' };
    expect(settingsIssue(setup().registry, 'in', settings)).toContain('query');
  });

  it.each([
    [
      'the E-string bypass',
      `UPDATE o SET x = E'\\'' WHERE id = :id; commit; create table pwned(x int); --'`,
    ],
    ['the dollar-quote bypass', "UPDATE o SET x = $$'$$ WHERE id = :id; commit; drop table o; --'"],
  ])('Q-745 point 5 WP-707 AC5 an update with %s is refused at save', (_, update) => {
    const { watermarkColumn: _w, ...connection } = IN_SETTINGS;
    const settings = {
      ...connection,
      query: 'SELECT id FROM o ORDER BY id',
      postAction: 'update',
      update,
    };
    expect(settingsIssue(setup().registry, 'in', settings)).toContain('update');
  });

  it('Q-745 point 5 the scanner reports E-strings and dollar quotes as unsupported', () => {
    expect(scanSql(BYPASS).unsupported).toBe(true);
    expect(scanSql('SELECT $tag$x$tag$').unsupported).toBe(true);
    expect(scanSql("SELECT 'it''s', \"a$b\", price$ FROM t WHERE x = :w").unsupported).toBe(false);
  });
});

describe('WP-707 review: the watermark at a cap boundary (Q-745 points 2 and 3)', () => {
  const tsRow = (id: number, ts: number) => ({ id: String(id), ts: String(ts) });
  const TS = { ...IN_SETTINGS, watermarkColumn: 'ts' };
  const ids = async (s: ReturnType<typeof setup>, i: number) =>
    (await s.stored(i))?.rows.map((r) => (r as { id: string }).id);
  const tieSetup = (options: Partial<DatabaseAdapterOptions> = {}) => {
    const s = setup([tsRow(1, 1), tsRow(2, 2), tsRow(3, 2), tsRow(4, 2), tsRow(5, 3)], options);
    s.fake.state.filterColumn = 'ts';
    return s;
  };

  it('REQ-CH-002 NFR-06 WP-707 AC3 rows tied on the last watermark at maxRows wait for the next poll', async () => {
    const s = tieSetup();
    await s.poll({ ...TS, maxRows: 3 });
    expect(await ids(s, 0)).toEqual(['1']);
    s.clock.advance(60_000);
    await s.poll({ ...TS, maxRows: 3 });
    expect(await ids(s, 1)).toEqual(['2', '3', '4']);
    s.clock.advance(60_000);
    await s.poll({ ...TS, maxRows: 3 });
    expect(await ids(s, 2)).toEqual(['5']);
  });

  it('REQ-CH-002 NFR-06 WP-707 AC3 rows tied on the last watermark at the size cap wait for the next poll', async () => {
    const three = Buffer.byteLength(
      JSON.stringify({ rows: [tsRow(1, 1), tsRow(2, 2), tsRow(3, 2)] }),
    );
    const s = tieSetup({ maxDocumentBytes: three + 2 });
    await s.poll(TS);
    expect(await ids(s, 0)).toEqual(['1']);
    s.clock.advance(60_000);
    await s.poll(TS);
    expect(await ids(s, 1)).toEqual(['2', '3', '4']);
    s.clock.advance(60_000);
    await s.poll(TS);
    expect(await ids(s, 2)).toEqual(['5']);
  });

  it('NFR-06 WP-707 AC3 a capped poll whose rows all tie fails with CONFIG_INVALID and stores nothing', async () => {
    const s = setup([tsRow(1, 5), tsRow(2, 5), tsRow(3, 5)]);
    s.fake.state.filterColumn = 'ts';
    expect(await s.poll({ ...TS, maxRows: 2 })).toMatchObject({
      received: 0,
      errorCode: 'CONFIG_INVALID',
    });
    s.clock.advance(60_000);
    await s.poll({ ...TS, maxRows: 2 });
    expect(s.fake.state.selects[1]?.params).toEqual([null]);
    expect(await s.poll({ ...TS, maxRows: 3 })).toMatchObject({ received: 1 });
  });

  it('Q-745 point 2 WP-707 AC3 a capped result not ordered by the watermark is CONFIG_INVALID', async () => {
    const s = setup([order(3), order(1), order(2)]);
    expect(await s.poll({ ...IN_SETTINGS, maxRows: 2 })).toMatchObject({
      received: 0,
      errorCode: 'CONFIG_INVALID',
    });
    s.clock.advance(60_000);
    expect(await s.poll(IN_SETTINGS)).toMatchObject({ received: 1, failed: 0 });
    expect(await s.stored(0)).toEqual({ rows: [order(3), order(1), order(2)] });
  });

  it('REQ-CH-002 NFR-08 WP-707 AC1 a failed store keeps the watermark and the next poll reads the same rows', async () => {
    const s = setup();
    s.sink.failNext = new SpurError('INTERNAL', 'store down');
    expect(await s.poll()).toMatchObject({ received: 0, failed: 1 });
    s.clock.advance(60_000);
    expect(await s.poll()).toMatchObject({ received: 1, failed: 0 });
    expect(s.fake.state.selects[1]?.params).toEqual([null]);
    expect(await s.stored(0)).toEqual({ rows: [order(1), order(2), order(3)] });
  });
});
