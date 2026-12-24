import { randomUUID } from 'node:crypto';
import { createMemoryTrackingStore, MemoryScheduleStore } from '@spur/adapters-local';
import { scheduleIdOf } from '@spur/engine';
import type { Job, ScheduleStore } from '@spur/ports';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { scheduleSyncFor } from '../src/sources/schedules.ts';
import { type ConfigEnv, headersFor, startConfigEnv, T } from './config-env.ts';
import { gql } from './fakes.ts';

// WP-309c (Q-289 point 2): under the `aws` runtime each snapshot publish syncs the tenant's poll
// schedules; under `local` and `memory` the API leaves them to the worker. Testcontainers Postgres,
// memory snapshots and the WP-401 test adapter (type `fake`), as the WP-502 tests.
const env = inject('env');
const as = headersFor(env);
const clock = { now: () => new Date() };

/** A memory schedule store that can be made to fail. */
class SwitchableStore implements ScheduleStore {
  readonly inner = new MemoryScheduleStore();
  failing = false;
  async upsert(id: string, cron: string, timezone: string, target: Job) {
    if (this.failing) throw new Error('scheduler down');
    await this.inner.upsert(id, cron, timezone, target);
  }
  async remove(id: string) {
    if (this.failing) throw new Error('scheduler down');
    await this.inner.remove(id);
  }
}

async function upsertChannel(ctx: ConfigEnv, input: Record<string, unknown>) {
  const r = await gql(
    ctx.yoga,
    `mutation ($input: ChannelInput!) {
      result: upsertChannel(input: $input) { value: channel { id scheduleCron } errors { field code message } }
    }`,
    await as('developer'),
    { input },
  );
  expect(r.body.errors).toBeUndefined();
  return r.body.data.result as {
    value: { id: string; scheduleCron: string | null } | null;
    errors: unknown[];
  };
}

const inbound = (over: Record<string, unknown> = {}) => ({
  code: `IN-${randomUUID()}`,
  name: 'Polled',
  direction: 'IN',
  type: 'fake',
  settings: { folder: 'in' },
  timezone: 'UTC',
  ...over,
});

describe('WP-309c AC5 the API syncs schedules after a publish under aws', () => {
  const store = new SwitchableStore();
  let ctx: ConfigEnv;
  beforeAll(async () => {
    const sync = scheduleSyncFor('aws', {
      schedules: store,
      tracking: createMemoryTrackingStore({ clock }),
    });
    expect(sync).toBeDefined();
    ctx = await startConfigEnv(env, 'spur_wp309c_aws', sync);
  });
  afterAll(async () => {
    await ctx?.close();
  });

  it('REQ-CH-002 WP-309c AC5 adding a cron upserts the schedule and removing it removes it', async () => {
    const created = await upsertChannel(ctx, inbound({ scheduleCron: '*/5 * * * *' }));
    expect(created.errors).toEqual([]);
    const id = created.value?.id ?? expect.unreachable();
    expect(store.inner.list()).toEqual([
      expect.objectContaining({
        id: scheduleIdOf(T.acme, id),
        cron: '*/5 * * * *',
        timezone: 'UTC',
        target: expect.objectContaining({ tenantId: T.acme, artifactId: id }),
      }),
    ]);

    const { code, name } =
      (await ctx.snapshots.current(T.acme)).channels.find((c) => c.id === id) ??
      expect.unreachable();
    const cleared = await upsertChannel(ctx, inbound({ id, code, name, scheduleCron: null }));
    expect(cleared.errors).toEqual([]);
    expect(store.inner.list()).toEqual([]);
  });

  it('REQ-CH-002 WP-309c AC5 a failing schedule store leaves the payload without errors and logs api.schedules_failed', async () => {
    store.failing = true;
    try {
      const before = ctx.logger.lines.length;
      const created = await upsertChannel(ctx, inbound({ scheduleCron: '0 * * * *' }));
      expect(created.errors).toEqual([]);
      expect(created.value?.scheduleCron).toBe('0 * * * *');
      const failed = ctx.logger.lines
        .slice(before)
        .filter((l) => l.message === 'api.schedules_failed');
      expect(failed).toEqual([
        {
          message: 'api.schedules_failed',
          data: expect.objectContaining({ tenantId: T.acme, errorCode: 'INTERNAL' }),
        },
      ]);
    } finally {
      store.failing = false;
    }
    // The next publish syncs again and catches up.
    expect((await upsertChannel(ctx, inbound())).errors).toEqual([]);
    expect(store.inner.list().map((e) => e.cron)).toEqual(['0 * * * *']);
  });
});

describe.each(['local', 'memory'] as const)('WP-309c AC6 under %s', (runtime) => {
  const store: ScheduleStore = { upsert: vi.fn(), remove: vi.fn() };
  let ctx: ConfigEnv;
  beforeAll(async () => {
    const sync = scheduleSyncFor(runtime, {
      schedules: store,
      tracking: createMemoryTrackingStore({ clock }),
    });
    expect(sync).toBeUndefined();
    ctx = await startConfigEnv(env, `spur_wp309c_${runtime}`, sync);
  });
  afterAll(async () => {
    await ctx?.close();
  });

  it(`REQ-ARC-002 WP-309c AC6 the API makes no ScheduleStore call on publish under ${runtime}`, async () => {
    const created = await upsertChannel(ctx, inbound({ scheduleCron: '*/5 * * * *' }));
    expect(created.errors).toEqual([]);
    expect((await ctx.snapshots.current(T.acme)).channels).toContainEqual(
      expect.objectContaining({ id: created.value?.id, scheduleCron: '*/5 * * * *' }),
    );
    expect(store.upsert).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });
});
