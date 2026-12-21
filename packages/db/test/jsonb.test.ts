import { createChannelSettingsRegistry, JSONB_COLUMN_SCHEMAS, SpurError } from '@spur/domain';
import { sql } from 'drizzle-orm';
import { jsonb as pgJsonb, pgTable, uuid } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ALL_TABLES, auditEvent, channel, partner, tenant } from '../schema/index.ts';
import {
  insertValidated,
  jsonbColumnsOf,
  updateValidated,
  validateJsonb,
  type Writer,
} from '../src/jsonb.ts';

const T = '01940000-0000-7000-8000-000000000001';

function fakeWriter() {
  const calls: { op: string; values: unknown }[] = [];
  const chain = { where: vi.fn(() => chain), onConflictDoNothing: vi.fn(() => chain) };
  const db = {
    insert: vi.fn(() => ({
      values: (values: unknown) => {
        calls.push({ op: 'insert', values });
        return chain;
      },
    })),
    update: vi.fn(() => ({
      set: (values: unknown) => {
        calls.push({ op: 'update', values });
        return chain;
      },
    })),
  } as unknown as Writer;
  return { db, calls };
}

const partnerRow = (attributes: unknown) => ({
  id: T,
  tenantId: T,
  code: 'P',
  name: 'P',
  isSelf: false,
  active: true,
  ackSlaMinutes: 60,
  attributes: attributes as Record<string, unknown>,
});

describe('jsonb write helper (WP-005)', () => {
  it('REQ-DB-004 every jsonb column of the schema has a WP-004 Zod schema, and no schema is orphaned', () => {
    const columns = Object.values(ALL_TABLES).flatMap((t) => jsonbColumnsOf(t).map((c) => c.key));
    expect(columns.sort()).toEqual(Object.keys(JSONB_COLUMN_SCHEMAS).sort());
  });

  it('WP-005 AC8 REQ-DB-004 an invalid jsonb value throws SpurError and inserts nothing', () => {
    const { db, calls } = fakeWriter();
    let error: unknown;
    try {
      insertValidated(db, partner, partnerRow({ duplicateControlNumberPolicy: 'ignore' }));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SpurError);
    expect(error).toMatchObject({
      code: 'CONFIG_INVALID',
      details: { column: 'partner.attributes' },
    });
    expect(calls).toEqual([]);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('WP-005 AC8 REQ-DB-006 a secret-named key in a jsonb value is rejected', () => {
    const { db, calls } = fakeWriter();
    expect(() =>
      insertValidated(db, tenant, {
        id: T,
        slug: 's',
        name: 'n',
        settings: { apiToken: 'x' },
        createdAt: new Date(0),
      }),
    ).toThrow(SpurError);
    expect(calls).toEqual([]);
  });

  it('REQ-DB-004 valid rows are inserted with their parsed values, one or many', () => {
    const { db, calls } = fakeWriter();
    insertValidated(db, partner, partnerRow({ duplicateControlNumberPolicy: 'warn' }));
    insertValidated(db, partner, [partnerRow({}), partnerRow({})]);
    expect(calls).toEqual([
      { op: 'insert', values: [partnerRow({ duplicateControlNumberPolicy: 'warn' })] },
      { op: 'insert', values: [partnerRow({}), partnerRow({})] },
    ]);
  });

  it('REQ-DB-004 updates validate only the jsonb columns they set', () => {
    const { db, calls } = fakeWriter();
    updateValidated(db, partner, { name: 'renamed' }, sql`true`);
    expect(() =>
      updateValidated(db, tenant, { settings: { retention: { payloadDays: 0 } } }, sql`true`),
    ).toThrow(SpurError);
    expect(calls).toEqual([{ op: 'update', values: { name: 'renamed' } }]);
  });

  it('REQ-DB-004 nullable audit images accept null', () => {
    expect(validateJsonb(auditEvent, { before: null, after: { a: 1 } })).toEqual({
      before: null,
      after: { a: 1 },
    });
  });

  it('REQ-DB-004 channel settings use the per-type schema registered by packages/channels', () => {
    const registry = createChannelSettingsRegistry();
    registry.register('sftp', z.object({ host: z.string() }));
    const row = { type: 'sftp', settings: { port: 22 } };
    expect(() => validateJsonb(channel, row, { channelSettings: registry })).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        details: expect.objectContaining({ column: 'channel.settings' }),
      }),
    );
    expect(validateJsonb(channel, row)).toEqual(row);
    expect(
      validateJsonb(
        channel,
        { type: 'sftp', settings: { host: 'h' } },
        { channelSettings: registry },
      ),
    ).toEqual({ type: 'sftp', settings: { host: 'h' } });
  });

  it('REQ-DB-004 a jsonb column without a registered schema is an internal error', () => {
    const stray = pgTable('stray', { id: uuid('id'), data: pgJsonb('data') });
    expect(() => validateJsonb(stray, { data: {} })).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }),
    );
    expect(validateJsonb(stray, { id: T })).toEqual({ id: T });
  });
});
