import { MemorySecretStore } from '@spur/adapters-local';
import type { Database } from '@spur/db';
import { partner } from '@spur/db/schema';
import type { AuditEntry } from '@spur/graphql';
import { describe, expect, it, vi } from 'vitest';
import { databaseWebhooksSource } from '../src/sources/webhooks.ts';
import { clock, T } from './fakes.ts';

// Unit tests of the WP-811 Postgres source over a fake transaction that holds one tenant row;
// webhooks.int.test.ts runs it on Postgres under RLS with the real compiler.

const PARTNER = '01940000-0000-7000-8000-000000000010';

function world(options: { httpsOnly?: boolean; enforce?: boolean } = {}) {
  let settings: Record<string, unknown> = {};
  const tenantRows = () => [{ id: T.acme, slug: 'acme', name: 'Acme', settings }];
  const select = () => ({
    from: (table: unknown) => {
      if (table === partner) return { where: async () => [{ id: PARTNER }] };
      const rows = Promise.resolve(tenantRows());
      return Object.assign(rows, { for: async () => tenantRows() });
    },
  });
  const update = () => ({
    set: (values: { settings: Record<string, unknown> }) => ({
      returning: async () => {
        settings = values.settings;
        return [{ id: T.acme }];
      },
    }),
  });
  const tx: Record<string, unknown> = { execute: async () => ({ rows: [] }), select, update };
  tx.transaction = async (fn: (t: unknown) => unknown) => fn(tx);
  const db = { transaction: async (fn: (t: unknown) => unknown) => fn(tx) } as unknown as Database;
  const secrets = new MemorySecretStore();
  const audits: AuditEntry[] = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const publish = vi.fn(async () => 1);
  const source = databaseWebhooksSource(
    {
      db,
      clock,
      publisher: { compile: async () => undefined, publish },
      secrets,
      httpsOnly: options.httpsOnly ?? false,
      ...(options.enforce ? { destinations: { enforce: true, allowedNetworks: [] } } : {}),
      logger,
    },
    T.acme,
  );
  const record = async (entry: AuditEntry) => {
    audits.push(entry);
  };
  return { source, secrets, audits, logger, publish, record, settings: () => settings };
}

const ok = <R>(result: { ok: R } | { errors: unknown }): R => {
  if (!('ok' in result)) throw new Error(JSON.stringify(result));
  return result.ok;
};

describe('WP-811 webhook source over a fake tenant row', () => {
  it('REQ-API-016 WP-811 AC1 AC2 AC3 AC4 the change cycle writes new refs and drops old ones', async () => {
    const w = world();
    const sub = ok(await w.source.upsert({ name: 'ERP', events: ['sent'] }, w.record));
    expect(await w.source.list()).toEqual([sub]);
    const withUrl = ok(await w.source.setUrl(sub.id, 'https://erp.example.com/x', w.record));
    expect(withUrl.secretRef).not.toBe(sub.secretRef);
    expect(await w.secrets.get(withUrl.secretRef)).toEqual({ url: 'https://erp.example.com/x' });
    const rotated = ok(await w.source.rotateSecret(sub.id, w.record));
    expect(rotated.secret).toHaveLength(43);
    await expect(w.secrets.get(withUrl.secretRef)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const ref = rotated.subscription.secretRef;
    ok(await w.source.delete(sub.id, w.record));
    await expect(w.secrets.get(ref)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(w.settings()).toEqual({});
    expect(w.publish).toHaveBeenCalledTimes(4);
    expect(w.audits.map((a) => a.action)).toEqual([
      'upsertWebhookSubscription',
      'setWebhookUrl',
      'rotateWebhookSecret',
      'deleteWebhookSubscription',
    ]);
    expect(JSON.stringify(w.audits)).not.toContain('erp.example.com');
  });

  it('REQ-SEC-001 WP-811 AC1 a partner the tenant does not have is refused', async () => {
    const w = world();
    const other = '01940000-0000-7000-8000-000000000099';
    const result = await w.source.upsert(
      { name: 'ERP', events: ['sent'], partnerIds: [PARTNER, other] },
      w.record,
    );
    expect(result).toMatchObject({ errors: [{ field: ['input', 'partnerIds', '1'] }] });
    expect(w.publish).not.toHaveBeenCalled();
  });

  it('REQ-SEC-012 WP-811 AC2 http under aws and internal literal addresses are refused', async () => {
    const w = world({ httpsOnly: true, enforce: true });
    const sub = ok(await w.source.upsert({ name: 'ERP', events: ['sent'] }, w.record));
    for (const url of ['http://erp.example.com/x', 'https://10.0.0.1/x']) {
      expect(await w.source.setUrl(sub.id, url, w.record)).toMatchObject({
        errors: [{ field: ['url'], code: 'CONFIG_INVALID' }],
      });
    }
  });

  it('REQ-SEC-003 WP-811 AC4 a failed delete keeps the change and logs no URL', async () => {
    const w = world();
    const sub = ok(await w.source.upsert({ name: 'ERP', events: ['sent'] }, w.record));
    await w.source.setUrl(sub.id, 'https://erp.example.com/do-not-log', w.record);
    vi.spyOn(w.secrets, 'delete').mockRejectedValueOnce(
      new Error('https://erp.example.com/do-not-log'),
    );
    expect('ok' in (await w.source.delete(sub.id, w.record))).toBe(true);
    expect(w.logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(w.logger.error.mock.calls)).not.toContain('do-not-log');
  });

  it('REQ-API-016 WP-811 sendTestWebhook waits for WP-813; unknown ids are NOT_FOUND', async () => {
    const w = world();
    const sub = ok(await w.source.upsert({ name: 'ERP', events: ['sent'] }, w.record));
    expect(await w.source.sendTest(sub.id)).toMatchObject({ errors: [{ code: 'UNAVAILABLE' }] });
    expect(await w.source.sendTest(PARTNER)).toMatchObject({ errors: [{ code: 'NOT_FOUND' }] });
    expect(await w.source.rotateSecret(PARTNER, w.record)).toMatchObject({
      errors: [{ code: 'NOT_FOUND' }],
    });
  });
});
