import { Readable } from 'node:stream';
import { SpurError } from '@spur/domain';
import { withDestinationHost } from '../destination/index.ts';
import type { InboundChannelAdapter, IncomingFile, PollScope } from '../types.ts';
import {
  type DatabaseAdapterOptions,
  DEFAULT_MAX_DOCUMENT_BYTES,
  inTransaction,
  openSession,
} from './connect.ts';
import type { DatabaseRow, DatabaseValue } from './dialect.ts';
import {
  DATABASE_SECRET_FIELDS,
  type DatabaseInboundSettings,
  databaseInboundSettingsSchema,
} from './settings.ts';
import { bindNamed } from './sql.ts';
import { withTlsRule } from './tls-rule.ts';

const OK = { ok: true, latencyMs: null, errorCode: null, message: null } as const;
const WATERMARK = 'watermark';

const DECIMAL = /^-?\d+(?:\.\d+)?$/;

/** Decimal strings compared exactly (int8 and numeric arrive as strings). */
function compareDecimal(a: string, b: string): number {
  const [ai = '', af = ''] = a.split('.');
  const [bi = '', bf = ''] = b.split('.');
  const scale = Math.max(af.length, bf.length);
  const x = BigInt(ai + af.padEnd(scale, '0'));
  const y = BigInt(bi + bf.padEnd(scale, '0'));
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Orders watermark values: numbers by value, decimal strings exactly, other strings by code
 * point, which orders ISO 8601 timestamps of one offset (the session runs in UTC).
 */
export function compareWatermarks(a: DatabaseValue, b: DatabaseValue): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const x = String(a);
  const y = String(b);
  if (DECIMAL.test(x) && DECIMAL.test(y)) return compareDecimal(x, y);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** What `afterStore` needs from the poll that made a file. */
interface Pending {
  scope: PollScope | undefined;
  rows: DatabaseRow[];
  watermark: DatabaseValue | undefined;
}

const HEADER = '{"rows":[';
const FOOTER = ']}';

/**
 * Rows as one document of at most `maxRows` rows under the byte cap, keeping order. The first
 * row that does not fit, by count or by size, ends it and is kept as `next`: proof that the
 * poll was capped, and the value a tie at the boundary is checked against.
 */
function documentCollector(maxRows: number, maxBytes: number) {
  const parts: string[] = [];
  let bytes = Buffer.byteLength(HEADER) + Buffer.byteLength(FOOTER);
  let next: DatabaseRow | undefined;
  let tooLarge = false;
  return {
    accept(row: DatabaseRow): boolean {
      if (next !== undefined) return false;
      const text = JSON.stringify(row);
      const size = Buffer.byteLength(text) + (parts.length > 0 ? 1 : 0);
      if (parts.length >= maxRows || bytes + size > maxBytes) {
        tooLarge = parts.length === 0;
        next = row;
        return false;
      }
      parts.push(text);
      bytes += size;
      return true;
    },
    get next() {
      return next;
    },
    get tooLarge() {
      return tooLarge;
    },
    /** The document of the first `count` rows accepted. */
    bytes: (count: number) =>
      Buffer.from(`${HEADER}${parts.slice(0, count).join(',')}${FOOTER}`, 'utf8'),
  };
}

const unordered = () =>
  new SpurError(
    'CONFIG_INVALID',
    'A capped poll needs rows ordered by the watermark column; add ORDER BY to the query',
    { details: { field: 'query' } },
  );

/**
 * The rows a capped watermark poll may store (Q-745 point 2, REQ-CH-002). The next poll reads
 * rows strictly above the stored watermark, so rows tied on the last value must all be in one
 * file: when the first row left out ties with the last row read, the whole tie group is held
 * back for the next poll. A capped result must be in non-decreasing watermark order, or the
 * rows left out could lie below the watermark and never be read. If every row read ties, one
 * file cannot hold the group: the poll fails with CONFIG_INVALID (raise `maxRows` or the size
 * cap) rather than skip rows or read the same rows forever.
 */
function keptRows(rows: DatabaseRow[], next: DatabaseRow, column: string): DatabaseRow[] {
  const values = [...rows, next].map((row) => row[column] ?? null);
  for (const [i, value] of values.entries()) {
    const before = i === 0 ? undefined : values[i - 1];
    if (value === null) throw unordered();
    if (before !== undefined && before !== null && compareWatermarks(value, before) < 0) {
      throw unordered();
    }
  }
  const last = values[rows.length - 1] as DatabaseValue;
  if (compareWatermarks(values[rows.length] as DatabaseValue, last) !== 0) return rows;
  const kept = rows.filter((row) => compareWatermarks(row[column] as DatabaseValue, last) < 0);
  if (kept.length === 0) {
    throw new SpurError(
      'CONFIG_INVALID',
      'More rows share one watermark value than one file holds; raise maxRows or the size cap',
      { details: { field: 'maxRows' } },
    );
  }
  return kept;
}

const stamp = (date: Date): string => date.toISOString().replace(/[-:.]/g, '');

/**
 * Inbound `database` (section 11, Q-745): each poll runs the query in a read-only transaction
 * and yields at most one file, `{ "rows": [...] }`, of at most `maxRows` rows and under the file
 * size cap (Q-745 point 2, NFR-06). Only after the store commits does `afterStore` keep the
 * highest watermark in the channel's poll state or run the `update` statement for each row read,
 * in one transaction (REQ-CH-002). A failed store leaves both untouched, so the rows come again.
 */
export function createDatabaseInboundAdapter(
  options: DatabaseAdapterOptions,
): InboundChannelAdapter<DatabaseInboundSettings> {
  const maxBytes = options.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  const pending = new WeakMap<IncomingFile, Pending>();

  const read = async (
    s: DatabaseInboundSettings,
    secrets: Record<string, string>,
    watermark: DatabaseValue,
    maxRows: number,
    accept?: (row: DatabaseRow) => boolean,
    signal?: AbortSignal,
  ): Promise<DatabaseRow[]> => {
    const { session, dialect } = await openSession(options, s, secrets, signal);
    const { text, params } = bindNamed(s.query, dialect, (name) =>
      name === WATERMARK ? watermark : undefined,
    );
    return inTransaction(session, true, () =>
      session.select(text, params, {
        maxRows,
        ...(accept === undefined ? {} : { accept }),
        ...(s.watermarkColumn === undefined ? {} : { orderBy: s.watermarkColumn }),
      }),
    );
  };

  const startWatermark = async (s: DatabaseInboundSettings, scope: PollScope | undefined) => {
    const stored = s.watermarkColumn === undefined ? undefined : await scope?.getValue(WATERMARK);
    return typeof stored === 'string' || typeof stored === 'number'
      ? stored
      : (s.initialWatermark ?? null);
  };

  return {
    type: 'database',
    settings: withTlsRule(
      withDestinationHost(databaseInboundSettingsSchema, options.destinations),
      options,
    ),
    secretFields: DATABASE_SECRET_FIELDS,
    async *poll(ctx, s, secrets) {
      // One row more than `maxRows` is asked for, so a poll knows whether it was capped.
      const collector = documentCollector(s.maxRows, maxBytes);
      const start = await startWatermark(s, ctx.poll);
      const fetched = await read(s, secrets, start, s.maxRows + 1, collector.accept, ctx.signal);
      if (fetched.length === 0) {
        if (collector.tooLarge) {
          throw new SpurError('FILE_TOO_LARGE', 'One row is larger than the file size cap', {
            details: { maxBytes },
          });
        }
        return;
      }
      let rows = fetched;
      let watermark: DatabaseValue | undefined;
      if (s.watermarkColumn !== undefined) {
        const column = s.watermarkColumn;
        const next = collector.next;
        if (
          ![...rows, ...(next === undefined ? [] : [next])].every((r) => Object.hasOwn(r, column))
        ) {
          throw new SpurError('CONFIG_INVALID', 'The query result has no watermark column', {
            details: { field: 'watermarkColumn' },
          });
        }
        if (next !== undefined) rows = keptRows(rows, next, column);
        watermark = rows
          .map((row) => row[column] as DatabaseValue)
          .filter((value) => value !== null)
          .reduce<DatabaseValue>(
            (max, value) => (max === null || compareWatermarks(value, max) > 0 ? value : max),
            start,
          );
      }
      const bytes = collector.bytes(rows.length);
      const now = ctx.clock.now();
      const file: IncomingFile = {
        remoteId: `database:${ctx.runId}:${now.toISOString()}`,
        name: `rows-${stamp(now)}.json`,
        size: bytes.length,
        modifiedAt: now,
        open: async () => Readable.from([bytes]),
        meta: { contentType: 'application/json' },
      };
      pending.set(file, { scope: ctx.poll, rows, watermark });
      yield file;
    },
    async afterStore(file, s, secrets) {
      const done = pending.get(file);
      if (done === undefined) return;
      if (s.postAction === 'update' && s.update !== undefined) {
        const sql = s.update;
        const { session, dialect } = await openSession(options, s, secrets);
        await inTransaction(session, false, async () => {
          for (const row of done.rows) {
            const { text, params } = bindNamed(sql, dialect, (name) =>
              Object.hasOwn(row, name) ? row[name] : undefined,
            );
            await session.execute(text, params);
          }
        });
      }
      if (done.watermark !== undefined && done.watermark !== null) {
        await done.scope?.putValue(WATERMARK, done.watermark);
      }
      pending.delete(file);
    },
    async test(s, secrets) {
      await read(s, secrets, s.initialWatermark ?? null, 0);
      return { ...OK };
    },
  };
}
