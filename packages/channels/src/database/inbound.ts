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

/** Rows as one document under the cap, keeping order: the first row that does not fit ends it. */
function documentCollector(maxBytes: number) {
  const parts: string[] = [];
  let bytes = Buffer.byteLength(HEADER) + Buffer.byteLength(FOOTER);
  let full = false;
  return {
    accept(row: DatabaseRow): boolean {
      if (full) return false;
      const text = JSON.stringify(row);
      const size = Buffer.byteLength(text) + (parts.length > 0 ? 1 : 0);
      if (bytes + size > maxBytes) {
        full = true;
        return false;
      }
      parts.push(text);
      bytes += size;
      return true;
    },
    get full() {
      return full;
    },
    bytes: () => Buffer.from(`${HEADER}${parts.join(',')}${FOOTER}`, 'utf8'),
  };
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
      session.select(text, params, { maxRows, ...(accept === undefined ? {} : { accept }) }),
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
      const collector = documentCollector(maxBytes);
      const start = await startWatermark(s, ctx.poll);
      const rows = await read(s, secrets, start, s.maxRows, collector.accept, ctx.signal);
      if (rows.length === 0) {
        if (collector.full) {
          throw new SpurError('FILE_TOO_LARGE', 'One row is larger than the file size cap', {
            details: { maxBytes },
          });
        }
        return;
      }
      let watermark: DatabaseValue | undefined;
      if (s.watermarkColumn !== undefined) {
        const column = s.watermarkColumn;
        if (!rows.every((row) => Object.hasOwn(row, column))) {
          throw new SpurError('CONFIG_INVALID', 'The query result has no watermark column', {
            details: { field: 'watermarkColumn' },
          });
        }
        watermark = rows
          .map((row) => row[column] as DatabaseValue)
          .filter((value) => value !== null)
          .reduce<DatabaseValue>(
            (max, value) => (max === null || compareWatermarks(value, max) > 0 ? value : max),
            start,
          );
      }
      const bytes = collector.bytes();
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
