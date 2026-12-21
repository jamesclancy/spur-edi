import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { ALL_TABLES, apiKey, grammar } from '../schema/index.ts';

const columnsOf = (table: (typeof ALL_TABLES)[keyof typeof ALL_TABLES]) =>
  Object.values(getTableColumns(table)).map((c) => c.name);

describe('Drizzle schema (WP-005)', () => {
  it('REQ-DB-001 the schema defines the 23 tables of section 7 under their SQL names', () => {
    expect(Object.keys(ALL_TABLES)).toHaveLength(23);
    for (const [name, table] of Object.entries(ALL_TABLES)) expect(getTableName(table)).toBe(name);
  });

  it('REQ-DB-001 every table except tenant and app_user carries a non-null tenant_id (Q-004)', () => {
    for (const [name, table] of Object.entries(ALL_TABLES)) {
      if (name === 'tenant' || name === 'app_user') continue;
      const column = Object.values(getTableColumns(table)).find((c) => c.name === 'tenant_id');
      expect(column, name).toBeDefined();
      expect(column?.notNull, name).toBe(name !== 'grammar');
    }
  });

  it('REQ-SEC-001 every child foreign key between tenant tables is composite on tenant_id', () => {
    for (const [name, table] of Object.entries(ALL_TABLES)) {
      for (const fk of getTableConfig(table).foreignKeys) {
        const ref = fk.reference();
        const parent = getTableName(ref.foreignTable);
        if (parent === 'tenant' || parent === 'app_user' || name === 'grammar') continue;
        expect(ref.columns.map((c) => c.name)[0], `${name} -> ${parent}`).toBe('tenant_id');
        expect(
          ref.foreignColumns.map((c) => c.name),
          `${name} -> ${parent}`,
        ).toEqual(['tenant_id', 'id']);
      }
    }
  });

  it('WP-005 AC11 REQ-DB-006 channel.secret_ref is the only secret-related column', () => {
    const hits = Object.entries(ALL_TABLES).flatMap(([name, table]) =>
      columnsOf(table)
        .filter((c) => /secret|password|passwd|token|credential|private|raw/i.test(c))
        .map((c) => `${name}.${c}`),
    );
    expect(hits).toEqual(['channel.secret_ref']);
  });

  it('WP-005 AC11 REQ-SEC-005 api_key has key_hash and no column for the raw key', () => {
    expect(columnsOf(apiKey).filter((c) => c.includes('key'))).toEqual(['key_hash']);
  });

  it('REQ-DB-001 shared grammars keep a unique key with nulls not distinct', () => {
    const [key] = getTableConfig(grammar).uniqueConstraints;
    expect(key?.nullsNotDistinct).toBe(true);
    expect(key?.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'editype',
      'message_type',
      'version',
    ]);
  });
});
