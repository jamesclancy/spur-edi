import type { Role } from '@spur/domain';
import { describe, expect, it, vi } from 'vitest';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { deleteWebhookSecret, rotateSecretValue } from '../src/webhooks.ts';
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
