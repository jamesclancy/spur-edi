import { type Role, webhookLogNamespace } from '@spur/domain';
import { describe, expect, it, vi } from 'vitest';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { deleteWebhookSecret, readWebhookDeliveries, rotateSecretValue } from '../src/webhooks.ts';
import { run } from './helpers.ts';

// WP-811 resolvers over the mock sources (CR-092); the Postgres source, the snapshot and the
// SecretStore are covered by apps/api/test/webhooks.int.test.ts.

const [acme, globex] = I.tenant as unknown as [string, string];
const [hookId] = I.webhook as unknown as [string];
const as = (role: Role, world: World = createMockWorld(), tenantId = acme) =>
  createStubContext(world, fixedClock(), { ...STUB_PRINCIPAL, tenantId, role });

const FIELDS = 'id name events partnerIds messageTypes includeTest active urlSet rotationEndsAt';
const LIST = `{ webhookSubscriptions { ${FIELDS} } }`;
const UPSERT = `mutation ($input: WebhookSubscriptionInput!) {
  upsertWebhookSubscription(input: $input) { subscription { ${FIELDS} } errors { field code } }
}`;
const SET_URL = `mutation ($id: ID!, $url: String!) {
  setWebhookUrl(id: $id, url: $url) { subscription { urlSet } errors { field code message } }
}`;
const ROTATE = `mutation ($id: ID!) {
  rotateWebhookSecret(id: $id) { subscription { rotationEndsAt } secret errors { field code } }
}`;
const DELETE = `mutation ($id: ID!) {
  deleteWebhookSubscription(id: $id) { deletedId errors { field code } }
}`;
const DELIVERIES = `query ($id: ID!) {
  webhookDeliveries(subscriptionId: $id) { edges { node { id } } pageInfo { hasNextPage } }
}`;
const TEST = `mutation ($id: ID!) { sendTestWebhook(id: $id) { subscription { id } errors { code } } }`;

const input = (extra: Record<string, unknown> = {}) => ({
  name: 'ERP',
  events: ['SENT', 'ACKNOWLEDGED'],
  ...extra,
});

describe('WP-811 AC1 upsertWebhookSubscription', () => {
  it('REQ-API-016 REQ-SEC-008 WP-811 AC1 creates, updates and audits without refs', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const created = await run(UPSERT, { input: input({ partnerIds: [I.partner[1]] }) }, ctx);
    const sub = created.data?.upsertWebhookSubscription.subscription;
    expect(sub).toMatchObject({
      name: 'ERP',
      events: ['SENT', 'ACKNOWLEDGED'],
      partnerIds: [I.partner[1]],
      messageTypes: null,
      includeTest: false,
      active: true,
      urlSet: false,
      rotationEndsAt: null,
    });
    const updated = await run(
      UPSERT,
      { input: { id: sub.id, name: 'ERP 2', events: ['FAILED'], active: false } },
      ctx,
    );
    expect(updated.data?.upsertWebhookSubscription.subscription).toMatchObject({
      id: sub.id,
      name: 'ERP 2',
      events: ['FAILED'],
      partnerIds: null,
      active: false,
    });
    const list = (await run(LIST, {}, ctx)).data?.webhookSubscriptions;
    expect(list.map((s: { id: string }) => s.id)).toEqual([hookId, sub.id]);
    const audits = world.data[acme]?.auditEvents.slice(-2);
    expect(audits?.map((a) => [a.action, a.entityType, a.entityId])).toEqual([
      ['upsertWebhookSubscription', 'webhook_subscription', sub.id],
      ['upsertWebhookSubscription', 'webhook_subscription', sub.id],
    ]);
    expect(JSON.stringify(list)).not.toContain('secretRef');
  });

  it.each([
    ['no events', input({ events: [] }), ['input', 'events']],
    ['a repeated event', input({ events: ['SENT', 'SENT'] }), ['input', 'events']],
    ['an empty name', input({ name: ' ' }), ['input', 'name']],
    ['a malformed id', input({ id: 'nope' }), ['input', 'id']],
    ['an unknown id', input({ id: I.partner[0] }), ['input', 'id']],
    [
      'a partner of another tenant',
      input({ partnerIds: [I.partner[3]] }),
      ['input', 'partnerIds', '0'],
    ],
  ])('REQ-CON-003 WP-811 AC1 %s is a user error that changes nothing', async (_, value, field) => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const before = JSON.stringify(world.data[acme]);
    const body = await run(UPSERT, { input: value }, ctx);
    expect(body.data?.upsertWebhookSubscription.subscription).toBeNull();
    expect(
      body.data?.upsertWebhookSubscription.errors.map((e: { field: string[] }) => e.field),
    ).toContainEqual(field);
    expect(JSON.stringify(world.data[acme])).toBe(before);
  });
});

describe('WP-811 AC2 setWebhookUrl', () => {
  it('REQ-SEC-003 WP-811 AC2 shows urlSet and never the URL', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const url = 'https://erp.example.com/hooks/do-not-echo';
    const set = await run(SET_URL, { id: hookId, url }, ctx);
    expect(set.data?.setWebhookUrl).toEqual({ subscription: { urlSet: true }, errors: [] });
    const list = await run(LIST, {}, ctx);
    for (const seen of [set, list, world.data[acme]?.auditEvents]) {
      expect(JSON.stringify(seen)).not.toContain('do-not-echo');
    }
  });

  it.each([
    ['not a URL', 'nope'],
    ['ftp', 'ftp://erp.example.com/x'],
    ['credentials', 'https://user:pw-do-not-echo@erp.example.com/x'],
    ['a user name', 'https://admin@erp.example.com/x'],
    ['too long', `https://erp.example.com/${'a'.repeat(2048)}`],
  ])('REQ-SEC-003 WP-811 AC2 %s is refused without echoing the URL', async (_, url) => {
    const body = await run(SET_URL, { id: hookId, url }, as('admin'));
    expect(body.data?.setWebhookUrl.subscription).toBeNull();
    expect(body.data?.setWebhookUrl.errors[0]).toMatchObject({
      field: ['url'],
      code: 'CONFIG_INVALID',
    });
    expect(JSON.stringify(body)).not.toContain('do-not-echo');
  });
});

describe('WP-811 AC3 rotateWebhookSecret', () => {
  it('REQ-SEC-005 REQ-SEC-017 WP-811 AC3 the secret is shown once, 43 characters', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const first = await run(ROTATE, { id: hookId }, ctx);
    const secret = first.data?.rotateWebhookSecret.secret;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The first secret replaces none, so nothing else signs.
    expect(first.data?.rotateWebhookSecret.subscription.rotationEndsAt).toBeNull();
    const second = await run(ROTATE, { id: hookId }, ctx);
    expect(second.data?.rotateWebhookSecret.secret).not.toBe(secret);
    expect(second.data?.rotateWebhookSecret.subscription.rotationEndsAt).toBe(
      '2026-12-22T12:00:00.000Z',
    );
    const list = await run(LIST, {}, ctx);
    for (const seen of [list, world.data[acme]?.auditEvents]) {
      expect(JSON.stringify(seen)).not.toContain(secret);
      expect(JSON.stringify(seen)).not.toContain(second.data?.rotateWebhookSecret.secret);
    }
  });

  it('REQ-SEC-017 WP-811 AC3 a second rotation in the window keeps the oldest secret until its end', () => {
    const now = new Date('2026-12-21T12:00:00Z');
    const one = rotateSecretValue({ url: 'https://x.example' }, 'A', now);
    expect(one).toEqual({ value: { url: 'https://x.example', secret: 'A' } });
    const two = rotateSecretValue(one.value, 'B', now);
    expect(two).toEqual({
      value: {
        url: 'https://x.example',
        secret: 'B',
        previousSecret: 'A',
        previousSecretEndsAt: '2026-12-22T12:00:00.000Z',
      },
      rotationEndsAt: '2026-12-22T12:00:00.000Z',
    });
    const later = new Date('2026-12-22T00:00:00Z');
    const three = rotateSecretValue(two.value, 'C', later);
    expect(three.value).toMatchObject({ secret: 'C', previousSecret: 'A' });
    expect(three.rotationEndsAt).toBe('2026-12-22T12:00:00.000Z');
    // After the window the newest secret becomes the old one, for a fresh 24 hours.
    const after = new Date('2026-12-23T00:00:00Z');
    expect(rotateSecretValue(three.value, 'D', after)).toEqual({
      value: {
        url: 'https://x.example',
        secret: 'D',
        previousSecret: 'C',
        previousSecretEndsAt: '2026-12-24T00:00:00.000Z',
      },
      rotationEndsAt: '2026-12-24T00:00:00.000Z',
    });
  });
});

describe('WP-811 AC4 deleteWebhookSubscription', () => {
  it('REQ-SEC-008 WP-811 AC4 removes the subscription and audits it', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const body = await run(DELETE, { id: hookId }, ctx);
    expect(body.data?.deleteWebhookSubscription).toEqual({ deletedId: hookId, errors: [] });
    expect((await run(LIST, {}, ctx)).data?.webhookSubscriptions).toEqual([]);
    expect(world.data[acme]?.auditEvents.at(-1)).toMatchObject({
      action: 'deleteWebhookSubscription',
      entityId: hookId,
    });
  });

  it('REQ-SEC-001 REQ-SEC-003 WP-811 AC4 deletes only well-formed refs of the own tenant', async () => {
    const secrets = { delete: vi.fn(async () => {}) };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const tenant = acme.toLowerCase();
    const own = `webhook/${tenant}/${I.webhook[0]}`;
    expect(await deleteWebhookSecret(secrets, tenant, own, logger)).toBe('deleted');
    for (const ref of [
      `webhook/${globex}/${I.webhook[0]}`,
      `alert/${tenant}/${I.webhook[0]}`,
      `webhook/${tenant}/${I.webhook[0]}/x`,
      `webhook/${tenant}/../${I.webhook[0]}`,
    ]) {
      expect(await deleteWebhookSecret(secrets, tenant, ref, logger)).toBe('skipped');
    }
    expect(secrets.delete).toHaveBeenCalledTimes(1);
    secrets.delete.mockRejectedValueOnce(new Error('echo https://x.example/do-not-echo'));
    expect(await deleteWebhookSecret(secrets, tenant, own, logger)).toBe('failed');
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('do-not-echo');
  });
});

describe('WP-811 declared fields implemented in WP-813', () => {
  it('REQ-API-016 WP-811 webhookDeliveries is an empty connection and sendTestWebhook answers', async () => {
    const ctx = as('admin');
    const deliveries = await run(DELIVERIES, { id: hookId }, ctx);
    expect(deliveries.data?.webhookDeliveries).toEqual({
      edges: [],
      pageInfo: { hasNextPage: false },
    });
    const test = await run(TEST, { id: hookId }, ctx);
    expect(test.data?.sendTestWebhook).toEqual({ subscription: { id: hookId }, errors: [] });
  });
});

describe('WP-813 webhookDeliveries reads the delivery log', () => {
  const PAGE = `query ($id: ID!, $after: String) {
    webhookDeliveries(subscriptionId: $id, first: 2, after: $after) {
      edges { node { id at attempt events status outcome error } }
      pageInfo { hasNextPage endCursor }
    }
  }`;
  const entry = (n: number) => ({
    id: '5b3f0b5e-8a2c-5d1e-9f40-1a2b3c4d5e6f',
    at: `2026-12-29T10:0${n}:00.000Z`,
    attempt: n,
    events: 3,
    status: n === 3 ? 200 : null,
    outcome: n === 3 ? 'delivered' : 'retrying',
    error: n === 3 ? null : 'CHANNEL_UNREACHABLE',
  });
  const withLog = (role: Role) => {
    const ctx = as(role);
    const ns = webhookLogNamespace(hookId);
    const state = new Map<string, unknown>([[`${ns}/seq`, 3]]);
    for (const n of [0, 1, 2, 3]) state.set(`${ns}/a.${n}`, entry(n));
    const reader = {
      getState: async (tenant: string, namespace: string, key: string) => {
        const value = tenant === acme ? state.get(`${namespace}/${key}`) : undefined;
        return value === undefined ? null : { value };
      },
    };
    ctx.sources.webhooks = {
      ...ctx.sources.webhooks,
      deliveries: (id, after, limit) => readWebhookDeliveries(reader, acme, id, after, limit),
    };
    return ctx;
  };

  it('REQ-API-016 REQ-API-002 WP-813 AC6 attempts newest first, with status and outcome, paged', async () => {
    const ctx = withLog('admin');
    const first = (await run(PAGE, { id: hookId }, ctx)).data?.webhookDeliveries;
    expect(first.edges.map((e: { node: unknown }) => e.node)).toEqual([entry(3), entry(2)]);
    expect(first.pageInfo.hasNextPage).toBe(true);
    const rest = (await run(PAGE, { id: hookId, after: first.pageInfo.endCursor }, ctx)).data
      ?.webhookDeliveries;
    // Attempt numbers start at 1: key a.0 is never written, so it is never read.
    expect(rest.edges.map((e: { node: { attempt: number } }) => e.node.attempt)).toEqual([1]);
    expect(rest.pageInfo.hasNextPage).toBe(false);
  });

  it.each(['developer', 'operator', 'viewer'] as const)(
    'REQ-API-016 WP-813 AC6 a %s may not read the delivery log',
    async (role) => {
      const body = await run(PAGE, { id: hookId }, withLog(role));
      expect(body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    },
  );
});

describe('WP-813 Q-1005 the delivery log scan is bounded', () => {
  const ns = webhookLogNamespace(hookId);
  const entry = (n: number) => ({
    id: '5b3f0b5e-8a2c-5d1e-9f40-1a2b3c4d5e6f',
    at: '2026-12-29T10:00:00.000Z',
    attempt: n,
    events: 1,
    status: 200,
    outcome: 'delivered',
    error: null,
  });
  /** A log whose `seq` is `seq` and whose live entries are `live`; counts every read. */
  const log = (seq: number, live: number[]) => {
    const keys: string[] = [];
    const reader = {
      getState: async (_tenant: string, namespace: string, key: string) => {
        expect(namespace).toBe(ns);
        keys.push(key);
        if (key === 'seq') return { value: seq };
        const n = Number(key.slice(2));
        return live.includes(n) ? { value: entry(n) } : null;
      },
    };
    const read = (after: string | null, limit: number) =>
      readWebhookDeliveries(reader, acme, hookId, after, limit);
    return { read, keys };
  };

  it('WP-813 AC6 a forged huge cursor is clamped to the latest attempt', async () => {
    const { read, keys } = log(5, [1, 2, 3, 4, 5]);
    const page = await read('999999999999999', 50);
    expect(page.items.map((d) => d.attempt)).toEqual([5, 4, 3, 2, 1]);
    expect(page).toMatchObject({ hasNextPage: false, endCursor: null });
    expect(keys).toEqual(['seq', 'a.5', 'a.4', 'a.3', 'a.2', 'a.1']);
    expect((await read('not-a-number', 50)).items).toEqual([]);
    keys.length = 0;
    // No log at all (seq absent or 0): a forged cursor reads only `seq`.
    const empty = log(0, []);
    expect(await empty.read('999999999999999', 50)).toEqual({
      items: [],
      endCursor: null,
      hasNextPage: false,
    });
    expect(empty.keys).toEqual(['seq']);
  });

  it('WP-813 AC6 a run of 19 missing entries does not end the log', async () => {
    // Attempt 30 is live, 29 down to 11 expired (19 entries), 10 live.
    const { read } = log(30, [30, 10]);
    const page = await read(null, 50);
    expect(page.items.map((d) => d.attempt)).toEqual([30, 10]);
  });

  it('WP-813 AC6 a run of 20 missing entries ends the log after a bounded number of reads', async () => {
    // Attempts 30 and 29 are live, 28 down to 2 expired, 1 is live but behind the run.
    const { read, keys } = log(30, [30, 29, 1]);
    const first = await read(null, 2);
    expect(first.items.map((d) => d.attempt)).toEqual([30, 29]);
    expect(first).toMatchObject({ hasNextPage: true, endCursor: '28' });
    keys.length = 0;
    const rest = await read(first.endCursor, 2);
    expect(rest).toEqual({ items: [], endCursor: null, hasNextPage: false });
    // `seq`, then 20 misses: never the other 7 expired keys or a.1.
    expect(keys).toHaveLength(21);
    expect(keys).not.toContain('a.1');
  });

  it('WP-813 AC6 a short gap is skipped, and the scan stops 20 reads past the last live entry', async () => {
    const { read, keys } = log(100, [100, 99, 90, 89]);
    const page = await read(null, 50);
    expect(page.items.map((d) => d.attempt)).toEqual([100, 99, 90, 89]);
    expect(page.hasNextPage).toBe(false);
    // `seq`, attempts 100 down to 89 (12 keys), then 20 misses.
    expect(keys).toHaveLength(1 + 12 + 20);
    expect(keys).not.toContain('a.68');
  });
});
