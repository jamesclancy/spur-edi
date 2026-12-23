import {
  type ChannelSettingsRegistry,
  JSONB_COLUMN_SCHEMAS,
  type JsonbColumn,
  SpurError,
} from '@spur/domain';
import { getTableColumns, getTableName, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { Database } from './client.ts';
import type { TenantTx } from './tenant.ts';

/** A Drizzle client or a transaction handle. */
export type Writer = Database | TenantTx;

export interface JsonbWriteOptions {
  /**
   * Per-type `channel.settings` schemas registered by packages/channels (REQ-DB-004). When
   * given, a channel row's settings are checked against its type's schema as well as the base.
   */
  channelSettings?: Pick<ChannelSettingsRegistry, 'parse'>;
}

export interface JsonbColumnRef {
  /** `table.column` with SQL names, the key of JSONB_COLUMN_SCHEMAS. */
  key: string;
  /** The property name on the Drizzle row object. */
  property: string;
}

/** The `jsonb` columns of a Drizzle table. */
export function jsonbColumnsOf(table: PgTable): JsonbColumnRef[] {
  const tableName = getTableName(table);
  return Object.entries(getTableColumns(table))
    .filter(([, column]) => column.getSQLType() === 'jsonb')
    .map(([property, column]) => ({ key: `${tableName}.${column.name}`, property }));
}

const isJsonbColumn = (key: string): key is JsonbColumn => Object.hasOwn(JSONB_COLUMN_SCHEMAS, key);

const invalid = (key: string, error: unknown): never => {
  if (error instanceof SpurError) {
    throw new SpurError(error.code, `Invalid value for ${key}`, {
      details: { column: key, ...error.details },
      cause: error,
    });
  }
  const issues = error instanceof z.ZodError ? z.treeifyError(error) : undefined;
  throw new SpurError('CONFIG_INVALID', `Invalid value for ${key}`, {
    details: { column: key, issues },
  });
};

function validateOne(
  table: PgTable,
  values: Record<string, unknown>,
  options: JsonbWriteOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...values };
  for (const { key, property } of jsonbColumnsOf(table)) {
    if (!Object.hasOwn(values, property)) continue;
    if (!isJsonbColumn(key)) {
      throw new SpurError('INTERNAL', 'A jsonb column has no Zod schema', {
        details: { column: key },
      });
    }
    const value = values[property];
    if (key === 'channel.settings' && options.channelSettings && typeof values.type === 'string') {
      try {
        out[property] = options.channelSettings.parse(values.type, value);
      } catch (error) {
        invalid(key, error);
      }
      continue;
    }
    const result = JSONB_COLUMN_SCHEMAS[key].safeParse(value);
    if (!result.success) invalid(key, result.error);
    else out[property] = result.data;
  }
  return out;
}

/**
 * Validates every `jsonb` value in a row (or rows) with its WP-004 schema (REQ-DB-004) and
 * returns the parsed values. Throws CONFIG_INVALID on the first invalid value.
 */
export function validateJsonb<T extends PgTable>(
  table: T,
  values: Partial<T['$inferInsert']>,
  options?: JsonbWriteOptions,
): Partial<T['$inferInsert']>;
export function validateJsonb<T extends PgTable>(
  table: T,
  values: T['$inferInsert'][],
  options?: JsonbWriteOptions,
): T['$inferInsert'][];
export function validateJsonb<T extends PgTable>(
  table: T,
  values: Partial<T['$inferInsert']> | T['$inferInsert'][],
  options: JsonbWriteOptions = {},
): unknown {
  if (Array.isArray(values)) return values.map((row) => validateOne(table, row, options));
  return validateOne(table, values as Record<string, unknown>, options);
}

/**
 * `db.insert(table).values(rows)` after validating every `jsonb` value. Validation runs before
 * the statement is built, so an invalid value inserts nothing. Returns the insert builder, so
 * callers can chain `.onConflictDoNothing()` or `.returning()`.
 */
export function insertValidated<T extends PgTable>(
  db: Writer,
  table: T,
  rows: T['$inferInsert'] | T['$inferInsert'][],
  options?: JsonbWriteOptions,
) {
  const valid = validateJsonb(table, Array.isArray(rows) ? rows : [rows], options);
  return db.insert(table).values(valid);
}

/** `db.update(table).set(values).where(where)` after validating every `jsonb` value. */
export function updateValidated<T extends PgTable>(
  db: Writer,
  table: T,
  values: Partial<T['$inferInsert']>,
  where: SQL,
  options?: JsonbWriteOptions,
) {
  const valid = validateJsonb(table, values, options);
  // Drizzle's update `set` type cannot be named for a generic T; `valid` is already typed by
  // T['$inferInsert'], so the cast only bridges the two generic forms.
  return db
    .update(table)
    .set(valid as never)
    .where(where);
}
