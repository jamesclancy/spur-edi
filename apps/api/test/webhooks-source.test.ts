import { MemorySecretStore } from '@spur/adapters-local';
import type { Database } from '@spur/db';
import { partner } from '@spur/db/schema';
import { webhookJobSchema, webhookLogNamespace } from '@spur/domain';
import type { AuditEntry } from '@spur/graphql';
import type { Job } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { databaseWebhooksSource } from '../src/sources/webhooks.ts';
import { clock, T } from './fakes.ts';

// Unit tests of the WP-811 Postgres source over a fake transaction that holds one tenant row;
// webhooks.int.test.ts runs it on Postgres under RLS with the real compiler.

const PARTNER = '01940000-0000-7000-8000-000000000010';

function world(options: { httpsOnly?: boolean; enforce?: boolean; queue?: boolean } = {}) {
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
  const sent: { queue: string; jobs: Job[] }[] = [];
  const state = new Map<string, unknown>();
  const source = databaseWebhooksSource(
    {
      db,
      clock,
      publisher: { compile: async () => undefined, publish },
      secrets,
      httpsOnly: options.httpsOnly ?? false,
      ...(options.enforce ? { destinations: { enforce: true, allowedNetworks: [] } } : {}),
      logger,
      tracking: {
        getState: async (_t, namespace, key) => {
          const value = state.get(`${namespace}/${key}`);
          return value === undefined ? null : { namespace, key, value, version: 1 };
        },
      },
      ...(options.queue
        ? { queue: { send: async (queue: string, jobs: Job[]) => void sent.push({ queue, jobs }) } }
        : {}),
    },
    T.acme,
  );
  const record = async (entry: AuditEntry) => {
    audits.push(entry);
  };
  return {
    source,
    secrets,
    audits,
    logger,
    publish,
    record,
    sent,
    state,
    settings: () => settings,
  };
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

  it('REQ-API-016 WP-813 sendTestWebhook queues one test event; unknown ids are NOT_FOUND', async () => {
    const w = world({ queue: true });
    const sub = ok(await w.source.upsert({ name: 'ERP', events: ['sent'] }, w.record));
    expect(ok(await w.source.sendTest(sub.id))).toEqual(sub);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]?.queue).toBe('webhook');
    const job = webhookJobSchema.parse(w.sent[0]?.jobs[0]);
    expect(job).toMatchObject({ tenantId: T.acme, subscriptionId: sub.id, attempt: 0 });
    expect(job.events).toMatchObject([{ type: 'sent', test: true }]);
    expect(await w.source.sendTest(PARTNER)).toMatchObject({ errors: [{ code: 'NOT_FOUND' }] });
    expect(w.sent).toHaveLength(1);
    const noQueue = world();
    const other = ok(
      await noQueue.source.upsert({ name: 'ERP', events: ['sent'] }, noQueue.record),
    );
    expect(await noQueue.source.sendTest(other.id)).toMatchObject({
      errors: [{ code: 'UNAVAILABLE' }],
    });
    expect(await w.source.rotateSecret(PARTNER, w.record)).toMatchObject({
      errors: [{ code: 'NOT_FOUND' }],
    });
  });

  it('WP-813 AC14 a refused literal address in a webhook URL says webhook destination', async () => {
    const w = world({ enforce: true });
    const sub = ok(await w.source.upsert({ name: 'ERP', events: ['sent'] }, w.record));
    expect(await w.source.setUrl(sub.id, 'https://10.0.0.1/x', w.record)).toEqual({
      errors: [
        {
          field: ['url'],
          code: 'CONFIG_INVALID',
          message: 'This address is not allowed as a webhook destination',
        },
      ],
    });
  });

  it('WP-813 Q-1005 a new subscription stores an empty value at its ref', async () => {
    const w = world();
    const sub = ok(await w.source.upsert({ name: 'ERP', events: ['sent'] }, w.record));
    expect(await w.secrets.get(sub.secretRef)).toEqual({});
    const again = ok(
      await w.source.upsert({ id: sub.id, name: 'ERP 2', events: ['sent'] }, w.record),
    );
    expect(again.secretRef).toBe(sub.secretRef);
  });

  it('WP-813 AC6 the delivery log is read newest first, page by page', async () => {
    const w = world();
    const sub = ok(await w.source.upsert({ name: 'ERP', events: ['sent'] }, w.record));
    const ns = webhookLogNamespace(sub.id);
    const entry = (n: number) => ({
      id: '5b3f0b5e-8a2c-5d1e-9f40-1a2b3c4d5e6f',
      at: `2026-12-29T10:00:0${n}.000Z`,
      attempt: n,
      events: 1,
      status: 500,
      outcome: 'retrying',
      error: 'CHANNEL_REJECTED',
    });
    w.state.set(`${ns}/seq`, 4);
    for (const n of [1, 2, 4]) w.state.set(`${ns}/a.${n}`, entry(n));
    const first = await w.source.deliveries(sub.id, null, 2);
    expect(first.items.map((d) => d.attempt)).toEqual([4, 2]);
    expect(first).toMatchObject({ hasNextPage: true, endCursor: '1' });
    const rest = await w.source.deliveries(sub.id, first.endCursor, 2);
    expect(rest).toMatchObject({ items: [entry(1)], hasNextPage: false, endCursor: null });
    expect(await w.source.deliveries(PARTNER, null, 50)).toMatchObject({ items: [] });
  });
});
