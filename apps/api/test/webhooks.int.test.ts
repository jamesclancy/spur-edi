import { withTenant } from '@spur/db';
import { membership, tenant } from '@spur/db/schema';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import {
  type ConfigEnv,
  codes,
  headersFor,
  probes,
  type Role,
  startConfigEnv,
  T,
  U,
} from './config-env.ts';
import { gql } from './fakes.ts';

// WP-811 (CR-092) against Testcontainers Postgres as spur_app under RLS, memory snapshots and the
// memory secret store: subscriptions in `tenant.settings`, the snapshot, URLs and signing secrets.
const env = inject('env');
let ctx: ConfigEnv;
let aws: ConfigEnv;
const as = headersFor(env);
const { rows, snapshotVersion, auditCount, lastAudit } = probes(() => ctx);

beforeAll(async () => {
  [ctx, aws] = await Promise.all([
    startConfigEnv(env, 'spur_wp811'),
    startConfigEnv(
      env,
      'spur_wp811aws',
      undefined,
      // As under runtime `aws`: https only and the REQ-SEC-012 destination policy.
      { destinations: { enforce: true, allowedNetworks: [] } },
      true,
    ),
  ]);
  // globex gets the local admin, for the cross-tenant checks (REQ-SEC-001).
  await withTenant(ctx.owner.db, T.globex, (tx) =>
    tx.insert(membership).values({ tenantId: T.globex, userId: U.admin, role: 'admin' }),
  );
});
afterAll(async () => {
  await Promise.all([ctx?.close(), aws?.close()]);
});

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
const DELIVERIES = `query ($id: ID!) { webhookDeliveries(subscriptionId: $id) { edges { node { id } } } }`;
const TEST = `mutation ($id: ID!) { sendTestWebhook(id: $id) { subscription { id } errors { code } } }`;

const call = async (
  query: string,
  variables: Record<string, unknown> = {},
  role: Role = 'admin',
  on: ConfigEnv = ctx,
  tenantSlug = 'acme',
) => (await gql(on.yoga, query, await as(role, tenantSlug), variables)).body;

const settings = async (tenantId: string = T.acme) =>
  (await rows(tenantId, sql`select settings from ${tenant}`))[0]?.settings as {
    webhooks?: { id: string; secretRef: string }[];
  };
const stored = async (id: string) => (await settings()).webhooks?.find((w) => w.id === id);
const create = async (name = 'ERP', on: ConfigEnv = ctx) => {
  const body = await call(UPSERT, { input: { name, events: ['SENT'] } }, 'admin', on);
  expect(body.data.upsertWebhookSubscription.errors).toEqual([]);
  return body.data.upsertWebhookSubscription.subscription.id as string;
};
const clear = (on: ConfigEnv = ctx) =>
  rows(T.acme, sql`update ${tenant} set settings = settings - 'webhooks'`).then(() => on);

describe('WP-811 AC1 upsertWebhookSubscription', () => {
  it('REQ-ARC-006 REQ-SEC-003 REQ-SEC-008 WP-811 AC1 stores, publishes by ref and audits', async () => {
    await clear();
    const version = await snapshotVersion(T.acme);
    const partner = (await rows(T.acme, sql`select id from partner limit 1`))[0]?.id as string;
    const input = {
      name: 'ERP',
      events: ['SENT', 'ACKNOWLEDGED'],
      partnerIds: [partner],
      messageTypes: ['INVOIC'],
    };
    const body = await call(UPSERT, { input });
    expect(body.data.upsertWebhookSubscription.errors).toEqual([]);
    const sub = body.data.upsertWebhookSubscription.subscription;
    expect(sub).toMatchObject({ ...input, includeTest: false, active: true, urlSet: false });
    expect(await snapshotVersion(T.acme)).toBe(version + 1);
    const ref = (await stored(sub.id))?.secretRef as string;
    expect(ref).toMatch(new RegExp(`^webhook/${T.acme}/`));
    expect((await ctx.snapshots.current(T.acme)).webhooks).toEqual([
      {
        id: sub.id,
        name: 'ERP',
        events: ['sent', 'acknowledged'],
        partnerIds: [partner],
        messageTypes: ['INVOIC'],
        includeTest: false,
        secretRef: ref,
      },
    ]);
    expect(await auditCount(T.acme, 'upsertWebhookSubscription', sub.id)).toBe(1);
    expect((await call(LIST)).data.webhookSubscriptions).toEqual([sub]);

    // Deactivated, it leaves the snapshot but stays listed.
    const off = await call(UPSERT, { input: { ...input, id: sub.id, active: false } });
    expect(off.data.upsertWebhookSubscription.subscription.active).toBe(false);
    expect((await ctx.snapshots.current(T.acme)).webhooks).toEqual([]);
  });

  it('REQ-SEC-001 REQ-CON-003 WP-811 AC1 a partner of another tenant is refused, nothing changes', async () => {
    const foreign = (await rows(T.globex, sql`select id from partner limit 1`))[0]?.id as string;
    const before = [await snapshotVersion(T.acme), await settings()];
    const body = await call(UPSERT, {
      input: { name: 'x', events: ['SENT'], partnerIds: [foreign] },
    });
    expect(body.data.upsertWebhookSubscription).toMatchObject({
      subscription: null,
      errors: [{ field: ['input', 'partnerIds', '0'], code: 'NOT_FOUND' }],
    });
    expect([await snapshotVersion(T.acme), await settings()]).toEqual(before);
  });
});

describe('WP-811 AC2 setWebhookUrl', () => {
  it('REQ-SEC-003 WP-811 AC2 the URL is only in the SecretStore, under a new ref', async () => {
    const id = await create();
    const first = (await stored(id))?.secretRef as string;
    const url = 'https://erp.example.com/hooks/url-part-811';
    const set = await call(SET_URL, { id, url });
    expect(set.data.setWebhookUrl).toEqual({ subscription: { urlSet: true }, errors: [] });
    const ref = (await stored(id))?.secretRef as string;
    expect(ref).not.toBe(first);
    expect(await ctx.secrets.get(ref)).toEqual({ url });
    const list = await call(LIST);
    expect(list.data.webhookSubscriptions.find((s: { id: string }) => s.id === id).urlSet).toBe(
      true,
    );
    expect((await lastAudit(T.acme, 'setWebhookUrl', id)).after).toMatchObject({ secretRef: ref });
    const events = await rows(T.acme, sql`select * from audit_event`);
    const snapshot = await ctx.snapshots.current(T.acme);
    for (const seen of [set, list, events, snapshot, await settings(), ctx.logger.lines]) {
      expect(JSON.stringify(seen)).not.toContain('url-part-811');
    }
  });

  it('REQ-SEC-012 WP-811 AC2 http is refused under aws and accepted otherwise', async () => {
    const url = 'http://erp.example.com/x';
    const id = await create('ERP', aws);
    const refused = await call(SET_URL, { id, url }, 'admin', aws);
    expect(refused.data.setWebhookUrl).toMatchObject({
      subscription: null,
      errors: [{ field: ['url'], code: 'CONFIG_INVALID' }],
    });
    expect(JSON.stringify(refused)).not.toContain(url);
    const ok = await call(SET_URL, { id, url: 'https://erp.example.com/x' }, 'admin', aws);
    expect(ok.data.setWebhookUrl.errors).toEqual([]);
    const local = await call(SET_URL, { id: await create(), url });
    expect(local.data.setWebhookUrl.errors).toEqual([]);
  });

  it.each([
    ['the metadata address', 'https://169.254.169.254/latest/meta-data'],
    ['a private address', 'https://10.1.2.3/hook'],
    ['credentials', 'https://user:pw@erp.example.com/x'],
  ])('REQ-SEC-012 WP-811 AC2 %s is refused at save under aws', async (_, url) => {
    const id = await create('ERP', aws);
    const body = await call(SET_URL, { id, url }, 'admin', aws);
    expect(body.data.setWebhookUrl.errors).toMatchObject([
      { field: ['url'], code: 'CONFIG_INVALID' },
    ]);
    expect(JSON.stringify(body)).not.toContain(url);
  });
});

describe('WP-811 AC3 rotateWebhookSecret', () => {
  it('REQ-SEC-005 REQ-SEC-017 WP-811 AC3 shown once; a second rotation keeps the oldest secret', async () => {
    const id = await create();
    await call(SET_URL, { id, url: 'https://erp.example.com/rotate' });
    const start = Date.now();
    const now = vi.spyOn(ctx.clock, 'now').mockImplementation(() => new Date(start));
    try {
      const refs = [(await stored(id))?.secretRef as string];
      const rotate = async () => {
        const body = await call(ROTATE, { id });
        expect(body.data.rotateWebhookSecret.errors).toEqual([]);
        refs.push((await stored(id))?.secretRef as string);
        return body.data.rotateWebhookSecret;
      };
      const one = await rotate();
      expect(one.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(one.subscription.rotationEndsAt).toBeNull();
      const two = await rotate();
      const ends = new Date(start + 24 * 3600_000).toISOString();
      expect(two.subscription.rotationEndsAt).toBe(ends);
      expect(await ctx.secrets.get(refs[2] as string)).toEqual({
        url: 'https://erp.example.com/rotate',
        secret: two.secret,
        previousSecret: one.secret,
        previousSecretEndsAt: ends,
      });
      // Ten minutes later, inside the window: the newest is replaced, the oldest kept.
      now.mockImplementation(() => new Date(start + 600_000));
      const three = await rotate();
      expect(three.subscription.rotationEndsAt).toBe(ends);
      expect(await ctx.secrets.get(refs[3] as string)).toMatchObject({
        secret: three.secret,
        previousSecret: one.secret,
        previousSecretEndsAt: ends,
      });
      // Every replaced ref is deleted; values are never overwritten in place.
      expect(new Set(refs).size).toBe(4);
      for (const old of refs.slice(0, 3)) {
        await expect(ctx.secrets.get(old)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }
      const list = await call(LIST);
      const events = await rows(T.acme, sql`select * from audit_event`);
      for (const seen of [list, events, await settings(), ctx.logger.lines]) {
        for (const secret of [one.secret, two.secret, three.secret]) {
          expect(JSON.stringify(seen)).not.toContain(secret);
        }
      }
    } finally {
      now.mockRestore();
    }
  });
});

describe('WP-811 AC4 deleteWebhookSubscription', () => {
  it('REQ-SEC-008 WP-811 AC4 removes the subscription and deletes its secret ref', async () => {
    const id = await create();
    await call(SET_URL, { id, url: 'https://erp.example.com/delete' });
    const ref = (await stored(id))?.secretRef as string;
    const deletes = vi.spyOn(ctx.secrets, 'delete');
    try {
      const body = await call(DELETE, { id });
      expect(body.data.deleteWebhookSubscription).toEqual({ deletedId: id, errors: [] });
      expect(deletes).toHaveBeenCalledWith(ref);
    } finally {
      deletes.mockRestore();
    }
    expect(await stored(id)).toBeUndefined();
    await expect(ctx.secrets.get(ref)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await ctx.snapshots.current(T.acme)).webhooks.map((w) => w.id)).not.toContain(id);
    expect(await auditCount(T.acme, 'deleteWebhookSubscription', id)).toBe(1);
  });

  it('REQ-SEC-001 WP-811 AC4 a tampered ref of another tenant is never deleted', async () => {
    const id = await create();
    const foreign = `webhook/${T.globex}/0190a000-0000-7000-8000-0000000008f2`;
    await ctx.secrets.put(foreign, { url: 'https://globex.example.com/x' });
    await rows(
      T.acme,
      sql`update ${tenant} set settings = jsonb_set(settings, '{webhooks}', (
        select jsonb_agg(case when w->>'id' = ${id} then jsonb_set(w, '{secretRef}', to_jsonb(${foreign}::text)) else w end)
        from jsonb_array_elements(settings->'webhooks') w))`,
    );
    const body = await call(DELETE, { id });
    expect(body.data.deleteWebhookSubscription.errors).toEqual([]);
    expect(await ctx.secrets.get(foreign)).toEqual({ url: 'https://globex.example.com/x' });
  });
});

describe('WP-811 AC5 limits, roles and tenants', () => {
  it('REQ-API-016 WP-811 AC5 the 21st subscription is a user error', async () => {
    await clear();
    for (let i = 1; i <= 20; i += 1) await create(`Hook ${i}`);
    const body = await call(UPSERT, { input: { name: 'Hook 21', events: ['SENT'] } });
    expect(body.data.upsertWebhookSubscription).toMatchObject({
      subscription: null,
      errors: [{ field: ['input'], code: 'CONFIG_INVALID' }],
    });
    expect((await settings()).webhooks).toHaveLength(20);
    await clear();
  });

  it.each(['developer', 'operator', 'viewer'] as const)(
    'REQ-API-003 WP-811 AC5 a %s gets FORBIDDEN on every webhook field',
    async (role) => {
      const id = await create();
      for (const [doc, vars] of [
        [LIST, {}],
        [DELIVERIES, { id }],
        [UPSERT, { input: { name: 'x', events: ['SENT'] } }],
        [SET_URL, { id, url: 'https://erp.example.com/x' }],
        [ROTATE, { id }],
        [DELETE, { id }],
        [TEST, { id }],
      ] as const) {
        expect(codes(await call(doc, vars, role))).toEqual(['FORBIDDEN']);
      }
    },
  );

  it('REQ-SEC-001 WP-811 AC5 another tenant sees and changes nothing, field by field', async () => {
    const id = await create();
    await call(SET_URL, { id, url: 'https://erp.example.com/tenant' });
    const before = [await settings(), await snapshotVersion(T.acme)];
    const ref = (await stored(id))?.secretRef as string;
    const globex = (doc: string, vars: Record<string, unknown>) =>
      call(doc, vars, 'admin', ctx, 'globex');
    expect((await globex(LIST, {})).data.webhookSubscriptions).toEqual([]);
    expect(codes(await globex(DELIVERIES, { id }))).toEqual(['NOT_FOUND']);
    const answers = [
      (await globex(UPSERT, { input: { id, name: 'x', events: ['SENT'] } })).data
        .upsertWebhookSubscription,
      (await globex(SET_URL, { id, url: 'https://evil.example.com/x' })).data.setWebhookUrl,
      (await globex(ROTATE, { id })).data.rotateWebhookSecret,
      (await globex(DELETE, { id })).data.deleteWebhookSubscription,
      (await globex(TEST, { id })).data.sendTestWebhook,
    ];
    for (const answer of answers) expect(answer.errors[0].code).toBe('NOT_FOUND');
    expect(answers[2].secret).toBeNull();
    expect([await settings(), await snapshotVersion(T.acme)]).toEqual(before);
    expect(await ctx.secrets.get(ref)).toEqual({ url: 'https://erp.example.com/tenant' });
    expect((await settings(T.globex)).webhooks).toBeUndefined();
  });
});
