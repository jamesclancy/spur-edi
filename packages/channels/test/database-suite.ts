import { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  type DatabaseAdapterOptions,
  type DatabaseDialectName,
  registerDatabaseChannel,
} from '../src/database/index.ts';
import { toChannelError } from '../src/errors.ts';
import { pollChannel } from '../src/poll.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { createChannelStateStore } from '../src/state.ts';
import type { OutboundChannelAdapter, OutgoingFile } from '../src/types.ts';
import { createReferenceSink, createStaticSecretStore, readAll } from '../testing/index.ts';
import { captureLogger, runId, TENANT } from './helpers.ts';

// The WP-707 adapter suite parameterised by dialect (WP-708 deliverable 3): watermark poll,
// post-action after commit, row cap, one-transaction write, upsert and identifier refusal,
// through the registry and the poll loop. Each dialect brings a harness over the same two
// tables as the partnerdb twin: `orders_out` (read) and `orders_in` (written, `order_no`
// unique).

export interface OrderIn {
  id: string;
  order_no: string;
  note: string | null;
}

export interface DialectHarness {
  dialect: Exclude<DatabaseDialectName, 'postgres'>;
  /** The acceptance criterion the suite proves for this harness, e.g. `WP-708 AC1`. */
  criterion: string;
  options(): Partial<DatabaseAdapterOptions>;
  secrets(): Record<string, string>;
  /** Connection settings: host, port, database, user, tls. */
  conn(): Record<string, unknown>;
  /** Reads `id`, `order_no` from `orders_out` above `:watermark` (null: all), by id. */
  watermarkQuery: string;
  /** Reads `id`, `order_no` from `orders_out` not yet exported, by id. */
  unexportedQuery: string;
  /** Marks the row `:id` of `orders_out` exported. */
  markUpdate: string;
  reset(): Promise<void>;
  addOrders(count: number, from?: number): Promise<void>;
  exportedCount(): Promise<number>;
  ordersIn(): Promise<OrderIn[]>;
  insertOrderIn(row: OrderIn): Promise<void>;
}

const REF = 'channel/partnerdb';

const channel = (direction: 'in' | 'out', settings: Record<string, unknown>): CompiledChannel => ({
  id: '0190a8f0-0000-7000-8000-0000000000d8',
  code: `PARTNERDB-${direction.toUpperCase()}`,
  name: 'Partner database',
  direction,
  type: 'database',
  settings: settings as CompiledChannel['settings'],
  secretRef: REF,
  timezone: 'UTC',
  archive: false,
});

function jsonFile(rows: unknown[]): OutgoingFile {
  const bytes = new TextEncoder().encode(JSON.stringify({ rows }));
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a8',
    filename: 'orders.json',
    size: bytes.length,
    sha256: '0'.repeat(64),
    open: async () => Readable.from([bytes]),
  };
}

/** A registry, sink and poll loop over the harness's dialect. */
export function adapterSetup(h: DialectHarness) {
  const clock = new TestClock('2026-06-01T10:00:00.000Z');
  const options = {
    destinations: { enforce: false, allowedNetworks: [] },
    ...h.options(),
  } as DatabaseAdapterOptions;
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerDatabaseChannel(registry, options);
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const sink = createReferenceSink({ blobs, tracking, clock });
  const secrets = createStaticSecretStore({ [REF]: h.secrets() });
  const state = createChannelStateStore(tracking, clock, TENANT);
  let run = 0;
  const poll = (extra: Record<string, unknown> = {}) =>
    pollChannel(channel('in', { ...h.conn(), dialect: h.dialect, ...extra }), {
      tenantId: TENANT,
      registry,
      secrets,
      state,
      sink,
      clock,
      logger: captureLogger(),
      runId: runId(++run),
    });
  const stored = async (index: number) => {
    const record = sink.received[index];
    if (record === undefined) return undefined;
    const blob = await blobs.get(record.blobKey);
    const doc = JSON.parse(new TextDecoder().decode(await readAll(blob))) as {
      rows: Record<string, unknown>[];
    };
    return doc.rows.map((r) => String(r.id));
  };
  const send = (rows: unknown[], extra: Record<string, unknown> = {}) => {
    const settings = { ...h.conn(), dialect: h.dialect, table: 'orders_in', ...extra };
    const parsed = registry.parseSettings('database', 'out', settings);
    const adapter = registry.get('database', 'out') as OutboundChannelAdapter<unknown>;
    const ctx = {
      tenantId: TENANT,
      channel: channel('out', settings),
      runId: runId(1),
      clock,
      logger: captureLogger(),
      signal: new AbortController().signal,
    };
    return adapter.send(ctx, jsonFile(rows), parsed, h.secrets());
  };
  return { clock, registry, sink, poll, stored, send };
}

export function databaseAdapterSuite(h: DialectHarness): void {
  const tag = `${h.criterion} (${h.dialect})`;
  const setup = () => adapterSetup(h);
  const watermark = { query: h.watermarkQuery, watermarkColumn: 'id' };

  describe(`WP-708 database adapter suite: ${h.dialect}`, () => {
    beforeEach(async () => {
      await h.reset();
    });

    it(`${tag} Q-745 REQ-CH-002 the watermark poll reads only rows above the last watermark`, async () => {
      await h.addOrders(2);
      const s = setup();
      expect(await s.poll(watermark)).toMatchObject({ received: 1, failed: 0 });
      expect(await s.stored(0)).toEqual(['1', '2']);
      await h.addOrders(1, 3);
      s.clock.advance(60_000);
      await s.poll(watermark);
      expect(await s.stored(1)).toEqual(['3']);
      s.clock.advance(60_000);
      expect(await s.poll(watermark)).toMatchObject({ received: 0, failed: 0 });
    });

    it(`${tag} REQ-CH-002 rows are marked only after the store commits`, async () => {
      await h.addOrders(3);
      const s = setup();
      const settings = { query: h.unexportedQuery, postAction: 'update', update: h.markUpdate };
      s.sink.failNext = new Error('store down');
      expect(await s.poll(settings)).toMatchObject({ received: 0, failed: 1 });
      expect(await h.exportedCount()).toBe(0);
      s.clock.advance(60_000);
      expect(await s.poll(settings)).toMatchObject({ received: 1, failed: 0 });
      expect(await s.stored(0)).toEqual(['1', '2', '3']);
      expect(await h.exportedCount()).toBe(3);
    });

    it(`${tag} NFR-06 a poll stores maxRows rows and leaves the rest for the next poll`, async () => {
      await h.addOrders(5);
      const s = setup();
      await s.poll({ ...watermark, maxRows: 2 });
      expect(await s.stored(0)).toEqual(['1', '2']);
      s.clock.advance(60_000);
      await s.poll({ ...watermark, maxRows: 2 });
      expect(await s.stored(1)).toEqual(['3', '4']);
    });

    it(`${tag} Q-745 point 4 1,000 rows in one transaction; a violation on row 500 writes nothing`, async () => {
      const rows = Array.from({ length: 1_000 }, (_, i) => ({
        id: i + 1,
        order_no: `PO-${i + 1}`,
      }));
      await setup().send(rows);
      expect(await h.ordersIn()).toHaveLength(1_000);
      await h.reset();
      const clash = rows.map((r, i) => (i === 499 ? { ...r, order_no: 'PO-1' } : r));
      const error = await setup()
        .send(clash)
        .catch((e: unknown) => toChannelError(e));
      expect(error).toMatchObject({ code: 'CHANNEL_REJECTED' });
      expect(await h.ordersIn()).toEqual([]);
    });

    it(`${tag} Q-745 point 4 upsert by key columns updates existing rows and inserts new ones`, async () => {
      await h.insertOrderIn({ id: '1', order_no: 'PO-1', note: 'old' });
      await setup().send(
        [
          { id: 1, orderNo: 'PO-1', remark: 'new' },
          { id: 2, orderNo: 'PO-2', remark: null },
        ],
        {
          columns: [
            { field: 'id', column: 'id' },
            { field: 'orderNo', column: 'order_no' },
            { field: 'remark', column: 'note' },
          ],
          mode: 'upsert',
          keyColumns: ['id'],
        },
      );
      expect(await h.ordersIn()).toEqual([
        { id: '1', order_no: 'PO-1', note: 'new' },
        { id: '2', order_no: 'PO-2', note: null },
      ]);
    });

    it(`${tag} Q-745 point 5 identifiers are refused, values are bound and stored literally`, async () => {
      const s = setup();
      for (const table of [
        'orders_in; DROP TABLE orders_in',
        'orders_in`',
        'orders_in]',
        'a.b.c',
      ]) {
        expect(() =>
          s.registry.parseSettings('database', 'out', { ...h.conn(), dialect: h.dialect, table }),
        ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
      }
      const bad = await s
        .send([{ id: 1, order_no: 'PO-1', 'note]; DROP TABLE orders_in; --': 'x' }])
        .catch((e: unknown) => toChannelError(e));
      expect(bad).toMatchObject({ code: 'CHANNEL_REJECTED', details: { reason: 'column-name' } });
      const nasty = "x'); DROP TABLE orders_in; -- \\' ]] `";
      await s.send([{ id: 7, order_no: 'PO-7', note: nasty }]);
      expect(await h.ordersIn()).toEqual([{ id: '7', order_no: 'PO-7', note: nasty }]);
    });
  });
}
