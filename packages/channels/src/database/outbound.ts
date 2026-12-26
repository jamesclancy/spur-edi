import { SpurError } from '@spur/domain';
import { z } from 'zod';
import { withDestinationHost } from '../destination/index.ts';
import { openSource } from '../stop.ts';
import type { OutboundChannelAdapter } from '../types.ts';
import { type DatabaseAdapterOptions, inTransaction, openSession } from './connect.ts';
import type { DatabaseValue } from './dialect.ts';
import {
  DATABASE_SECRET_FIELDS,
  type DatabaseOutboundSettings,
  databaseIdentifierSchema,
  databaseOutboundSettingsSchema,
} from './settings.ts';
import { withTlsRule } from './tls-rule.ts';

const OK = { ok: true, latencyMs: null, errorCode: null, message: null } as const;

const valueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
/** The outbound document: the shape an inbound `database` channel produces (Q-745 point 4). */
const documentSchema = z.object({ rows: z.array(z.record(z.string(), valueSchema)) });

const rejected = (reason: string): SpurError =>
  new SpurError('CHANNEL_REJECTED', 'The file is not a rows document this table accepts', {
    details: { reason },
  });

interface Write {
  columns: string[];
  values: DatabaseValue[];
}

/** Rows as columns and values, through the column map when there is one. */
function toWrites(
  rows: readonly Record<string, DatabaseValue>[],
  s: DatabaseOutboundSettings,
): Write[] {
  return rows.map((row) => {
    const pairs =
      s.columns === undefined
        ? Object.entries(row)
        : s.columns
            .filter((c) => Object.hasOwn(row, c.field))
            .map((c) => [c.column, row[c.field] as DatabaseValue] as const);
    if (pairs.length === 0) throw rejected('empty-row');
    if (
      s.columns === undefined &&
      pairs.some(([c]) => !databaseIdentifierSchema.safeParse(c).success)
    ) {
      throw rejected('column-name');
    }
    const columns = pairs.map(([c]) => c);
    if (s.keyColumns?.some((k) => !columns.includes(k))) throw rejected('key-missing');
    return { columns, values: pairs.map(([, v]) => v) };
  });
}

async function readBytes(source: AsyncIterable<unknown>): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

function parseDocument(bytes: Uint8Array): Record<string, DatabaseValue>[] {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw rejected('json');
  }
  const parsed = documentSchema.safeParse(json);
  if (!parsed.success) throw rejected('shape');
  return parsed.data.rows;
}

/**
 * Outbound `database` (section 11, Q-745 point 4): parses the JSON rows document and writes
 * every row in one transaction, as INSERT or as an upsert on the key columns. Any failure rolls
 * the whole file back, so a failed delivery writes nothing and the backoff schedule applies.
 * Values are always bound parameters (Q-745 point 5).
 */
export function createDatabaseOutboundAdapter(
  options: DatabaseAdapterOptions,
): OutboundChannelAdapter<DatabaseOutboundSettings> {
  return {
    type: 'database',
    settings: withTlsRule(
      withDestinationHost(databaseOutboundSettingsSchema, options.destinations),
      options,
    ),
    secretFields: DATABASE_SECRET_FIELDS,
    supportsRename: false,
    async send(ctx, file, s, secrets) {
      const startedAt = ctx.clock.now();
      const bytes = await readBytes(await openSource(ctx.signal, file));
      const writes = toWrites(parseDocument(bytes), s);
      const keys = s.mode === 'upsert' ? s.keyColumns : undefined;
      const { session, dialect } = await openSession(options, s, secrets, ctx.signal);
      await inTransaction(session, false, async () => {
        for (const write of writes) {
          await session.execute(
            dialect.insertStatement(s.table, write.columns, keys),
            write.values,
          );
        }
      });
      return {
        remoteName: s.table,
        bytes: bytes.length,
        startedAt,
        completedAt: ctx.clock.now(),
      };
    },
    async test(s, secrets) {
      const { session, dialect } = await openSession(options, s, secrets);
      const probe = `SELECT * FROM ${dialect.quoteIdentifier(s.table)} WHERE 1 = 0`;
      await inTransaction(session, true, () => session.select(probe, [], { maxRows: 0 }));
      return { ...OK };
    },
  };
}
