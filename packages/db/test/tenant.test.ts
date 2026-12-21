import { SpurError } from '@spur/domain';
import { describe, expect, it, vi } from 'vitest';
import { parseTenantId, type TransactionRunner, withTenant } from '../src/tenant.ts';

const TENANT = '01940000-0000-7000-8000-000000000001';

/** A fake Drizzle client recording the statements run in its one transaction. */
function fakeDb() {
  const executed: unknown[] = [];
  const tx = { execute: vi.fn(async (query: unknown) => executed.push(query)) };
  const db = {
    transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  } as unknown as TransactionRunner;
  return { db, tx, executed };
}

describe('withTenant (WP-005)', () => {
  it('REQ-DB-001 withTenant rejects a tenant id that is not a UUID before opening a transaction', async () => {
    const { db } = fakeDb();
    for (const bad of ['', 'acme', "1'; drop table partner; --", `${TENANT}x`]) {
      const run = withTenant(db, bad, async () => 'never');
      await expect(run).rejects.toBeInstanceOf(SpurError);
      await expect(run).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    }
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('REQ-DB-001 withTenant sets app.tenant_id locally first, then runs fn in the transaction', async () => {
    const { db, tx, executed } = fakeDb();
    const result = await withTenant(db, TENANT.toUpperCase(), async (t) => {
      expect(t).toBe(tx);
      expect(executed).toHaveLength(1);
      return 42;
    });
    expect(result).toBe(42);
    const query = executed[0] as { queryChunks: unknown[] };
    const text = JSON.stringify(query.queryChunks);
    expect(text).toContain("select set_config('app.tenant_id', ");
    expect(text).toContain(', true)');
    expect(query.queryChunks).toContain(TENANT);
  });

  it('REQ-DB-001 parseTenantId returns the canonical lower-case id', () => {
    expect(parseTenantId(TENANT.toUpperCase())).toBe(TENANT);
    expect(() => parseTenantId(42)).toThrow(SpurError);
  });
});
