import { tenant } from '@spur/db/schema';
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
} from './config-env.ts';
import { gql } from './fakes.ts';

// WP-712 (CR-042) against Testcontainers Postgres as spur_app under RLS, memory snapshots and
// the memory secret store: alert rules in `tenant.settings`, the snapshot and webhook URLs.
const env = inject('env');
let ctx: ConfigEnv;
let aws: ConfigEnv;
const as = headersFor(env);
const { rows, snapshotVersion, auditCount, lastAudit } = probes(() => ctx);

beforeAll(async () => {
  [ctx, aws] = await Promise.all([
    startConfigEnv(env, 'spur_wp712'),
    startConfigEnv(
      env,
      'spur_wp712aws',
      undefined,
      // As under runtime `aws`: the REQ-SEC-012 destination policy is enforced.
      { destinations: { enforce: true, allowedNetworks: [] } },
      true,
    ),
  ]);
});
afterAll(async () => {
  await Promise.all([ctx?.close(), aws?.close()]);
});

const FIELDS = 'name errorCodes partnerIds ackOverdue notifyKind emailTo webhookSet';
const LIST = `{ alertRules { ${FIELDS} } }`;
const SET = `mutation ($rules: [AlertRuleInput!]!) {
  setAlertRules(rules: $rules) { rules { ${FIELDS} } errors { field code message } }
}`;
const WEBHOOK = `mutation ($name: String!, $url: String!) {
  setAlertRuleWebhook(name: $name, url: $url) { rules { ${FIELDS} } errors { field code message } }
}`;

const email = { name: 'Mail', ackOverdue: true, notifyKind: 'EMAIL', emailTo: ['ops@example.com'] };
const hook = { name: 'Slack', errorCodes: ['CHANNEL_AUTH'], notifyKind: 'WEBHOOK' };

const call = async (
  query: string,
  variables: Record<string, unknown> = {},
  role: Role = 'admin',
  on: ConfigEnv = ctx,
) => (await gql(on.yoga, query, await as(role), variables)).body;

const storedSettings = async () =>
  (await rows(T.acme, sql`select settings from ${tenant}`))[0]?.settings as Record<string, unknown>;

describe('WP-712 AC1 setAlertRules', () => {
  it('REQ-ARC-006 REQ-SEC-008 WP-712 AC1 replaces the rules, publishes them and audits', async () => {
    const version = await snapshotVersion(T.acme);
    const audits = await auditCount(T.acme, 'setAlertRules', T.acme);
    const body = await call(SET, { rules: [email, hook] });
    expect(body.data.setAlertRules.errors).toEqual([]);
    expect(body.data.setAlertRules.rules.map((r: { name: string }) => r.name)).toEqual([
      'Mail',
      'Slack',
    ]);
    expect(await snapshotVersion(T.acme)).toBe(version + 1);
    const expected = [
      {
        name: 'Mail',
        on: { ackOverdue: true },
        notify: { kind: 'email', to: ['ops@example.com'] },
      },
      { name: 'Slack', on: { errorCodes: ['CHANNEL_AUTH'] }, notify: { kind: 'webhook' } },
    ];
    expect((await ctx.snapshots.current(T.acme)).alertRules).toEqual(expected);
    expect((await storedSettings()).alertRules).toEqual(expected);
    expect(await auditCount(T.acme, 'setAlertRules', T.acme)).toBe(audits + 1);
    expect((await lastAudit(T.acme, 'setAlertRules', T.acme)).after).toEqual({
      alertRules: expected,
    });
    // Tenant B is untouched.
    const other = await rows(T.globex, sql`select settings from ${tenant}`);
    expect(JSON.stringify(other)).not.toContain('Slack');
  });
});

describe('WP-712 AC2 invalid rules', () => {
  it('REQ-CON-003 WP-712 AC2 errors with paths, no write, no snapshot, no audit', async () => {
    await call(SET, { rules: [email] });
    const before = [await snapshotVersion(T.acme), await storedSettings()];
    const audits = await auditCount(T.acme, 'setAlertRules', T.acme);
    const body = await call(SET, {
      rules: [
        { name: 'x', notifyKind: 'EMAIL', emailTo: ['a@example.com'] },
        { ...email, name: 'y', errorCodes: ['NOPE'] },
      ],
    });
    expect(
      body.data.setAlertRules.errors.map((e: { field: string[] }) => e.field.join('.')),
    ).toEqual(['rules.0', 'rules.1.errorCodes.0']);
    expect([await snapshotVersion(T.acme), await storedSettings()]).toEqual(before);
    expect(await auditCount(T.acme, 'setAlertRules', T.acme)).toBe(audits);
  });
});

describe('WP-712 AC3 webhook URLs', () => {
  it('REQ-CH-004 REQ-SEC-003 WP-712 AC3 WP-802 AC3 the URL is only in the SecretStore', async () => {
    await call(SET, { rules: [email, hook] });
    const url = 'https://hooks.example.com/services/T0/B0/secret-part-712';
    const set = await call(WEBHOOK, { name: 'Slack', url });
    expect(set.data.setAlertRuleWebhook.errors).toEqual([]);
    const list = await call(LIST, {}, 'viewer');
    expect(list.data.alertRules.find((r: { name: string }) => r.name === 'Slack')).toMatchObject({
      webhookSet: true,
    });
    const config = await ctx.snapshots.current(T.acme);
    const rule = config.alertRules.find((r) => r.name === 'Slack');
    const ref = rule?.notify.kind === 'webhook' ? rule.notify.urlSecretRef : undefined;
    expect(ref).toMatch(new RegExp(`^alert/${T.acme}/`));
    expect(await ctx.secrets.get(ref as string)).toEqual({ url });

    // A replace keeping the name keeps the URL; removing the rule drops it.
    const kept = await call(SET, { rules: [hook] });
    expect(kept.data.setAlertRules.rules[0].webhookSet).toBe(true);
    expect(await ctx.secrets.get(ref as string)).toEqual({ url });
    await call(SET, { rules: [email] });
    // WP-802 AC3 (CR-088): the secret is deleted, not overwritten.
    await expect(ctx.secrets.get(ref as string)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const events = await rows(T.acme, sql`select * from audit_event`);
    for (const seen of [
      set,
      list,
      kept,
      config,
      events,
      await storedSettings(),
      ctx.logger.lines,
    ]) {
      expect(JSON.stringify(seen)).not.toContain('secret-part-712');
    }
  });

  it('REQ-CON-003 WP-712 AC3 an unknown rule or an email rule is a user error', async () => {
    await call(SET, { rules: [email] });
    const url = 'https://hooks.example.com/x';
    for (const [name, code] of [
      ['Nope', 'NOT_FOUND'],
      ['Mail', 'CONFLICT'],
    ]) {
      const body = await call(WEBHOOK, { name, url });
      expect(body.data.setAlertRuleWebhook.errors).toMatchObject([{ field: ['name'], code }]);
    }
  });
});

describe('WP-802 secret clean-up of removed webhook rules', () => {
  const url = 'https://hooks.example.com/services/T0/B0/secret-part-802';
  const refOfRule = async (name: string) => {
    const rule = (await ctx.snapshots.current(T.acme)).alertRules.find((r) => r.name === name);
    return (rule?.notify.kind === 'webhook' ? rule.notify.urlSecretRef : undefined) as string;
  };

  it('WP-802 AC4 a failing delete leaves the rules saved and logs one line with the rule name', async () => {
    await call(SET, { rules: [email, hook] });
    await call(WEBHOOK, { name: 'Slack', url });
    const ref = await refOfRule('Slack');
    const version = await snapshotVersion(T.acme);
    const failing = vi
      .spyOn(ctx.secrets, 'delete')
      .mockRejectedValueOnce(new Error(`Secrets Manager echoed ${url}`));
    const from = ctx.logger.lines.length;
    try {
      const body = await call(SET, { rules: [email] });
      expect(body.data.setAlertRules.errors).toEqual([]);
      expect(body.data.setAlertRules.rules.map((r: { name: string }) => r.name)).toEqual(['Mail']);
    } finally {
      failing.mockRestore();
    }
    expect(await snapshotVersion(T.acme)).toBe(version + 1);
    expect((await storedSettings()).alertRules).toEqual([
      {
        name: 'Mail',
        on: { ackOverdue: true },
        notify: { kind: 'email', to: ['ops@example.com'] },
      },
    ]);
    const failed = ctx.logger.lines
      .slice(from)
      .filter((l) => l.message === 'alert.webhook_secret_delete_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({ tenantId: T.acme, rule: 'Slack', ref });
    expect(JSON.stringify(ctx.logger.lines)).not.toContain('secret-part-802');
    // The secret is left for a later clean-up; nothing else was lost.
    expect(await ctx.secrets.get(ref)).toEqual({ url });
  });

  it('WP-802 AC3 REQ-SEC-003 a removed rule never deletes a ref outside its tenant', async () => {
    const foreign = `alert/${T.globex}/0190a000-0000-7000-8000-0000000008f2`;
    await ctx.secrets.put(foreign, { url: 'https://hooks.example.com/globex' });
    // A tampered row: Acme's rule names a ref of tenant Globex.
    await rows(
      T.acme,
      sql`update ${tenant} set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{alertRules}', ${JSON.stringify(
        [
          {
            name: 'Slack',
            on: { errorCodes: ['CHANNEL_AUTH'] },
            notify: { kind: 'webhook', urlSecretRef: foreign },
          },
        ],
      )}::jsonb)`,
    );
    const body = await call(SET, { rules: [email] });
    expect(body.data.setAlertRules.errors).toEqual([]);
    expect(await ctx.secrets.get(foreign)).toEqual({ url: 'https://hooks.example.com/globex' });
  });
});

describe('WP-712 AC4 https under runtime aws', () => {
  it('REQ-SEC-012 WP-712 AC4 an http webhook URL is refused under aws, accepted otherwise', async () => {
    const url = 'http://hooks.example.com/x';
    for (const on of [aws, ctx]) await call(SET, { rules: [hook] }, 'admin', on);
    const refused = await call(WEBHOOK, { name: 'Slack', url }, 'admin', aws);
    expect(refused.data.setAlertRuleWebhook).toMatchObject({
      rules: null,
      errors: [{ field: ['url'], code: 'CONFIG_INVALID' }],
    });
    expect(JSON.stringify(refused)).not.toContain(url);
    const ok = await call(
      WEBHOOK,
      { name: 'Slack', url: 'https://hooks.example.com/x' },
      'admin',
      aws,
    );
    expect(ok.data.setAlertRuleWebhook.errors).toEqual([]);
    const local = await call(WEBHOOK, { name: 'Slack', url }, 'admin', ctx);
    expect(local.data.setAlertRuleWebhook.errors).toEqual([]);
  });
});

describe('WP-712 AC4 literal webhook addresses under runtime aws', () => {
  const literalHook = { ...hook, name: 'Literal' };
  it.each([
    ['the metadata address', 'https://169.254.169.254/latest/meta-data'],
    ['a private IPv4 address', 'https://10.1.2.3/hook'],
    ['the IPv6 loopback', 'https://[::1]/hook'],
  ])('REQ-SEC-012 WP-712 AC4 %s is refused at save', async (_, url) => {
    await call(SET, { rules: [literalHook] }, 'admin', aws);
    const body = await call(WEBHOOK, { name: 'Literal', url }, 'admin', aws);
    expect(body.data.setAlertRuleWebhook).toMatchObject({
      rules: null,
      errors: [{ field: ['url'], code: 'CONFIG_INVALID' }],
    });
    expect(JSON.stringify(body)).not.toContain(url);
    const list = await call(LIST, {}, 'admin', aws);
    expect(list.data.alertRules[0].webhookSet).toBe(false);
  });

  it('REQ-SEC-012 WP-712 AC4 a public host passes the save-time check', async () => {
    await call(SET, { rules: [literalHook] }, 'admin', aws);
    const url = 'https://hooks.slack.com/services/T0/B0/x';
    const body = await call(WEBHOOK, { name: 'Literal', url }, 'admin', aws);
    expect(body.data.setAlertRuleWebhook.errors).toEqual([]);
    const literal = await call(
      WEBHOOK,
      { name: 'Literal', url: 'https://203.0.114.9/x' },
      'admin',
      aws,
    );
    expect(literal.data.setAlertRuleWebhook.errors).toEqual([]);
  });
});

describe('WP-712 AC5 roles', () => {
  it.each(['developer', 'operator', 'viewer'] as const)(
    'REQ-SEC-003 WP-712 AC5 a %s reads alertRules and gets FORBIDDEN on both mutations',
    async (role) => {
      expect((await call(LIST, {}, role)).errors).toBeUndefined();
      expect(codes(await call(SET, { rules: [email] }, role))).toEqual(['FORBIDDEN']);
      const url = 'https://hooks.example.com/x';
      expect(codes(await call(WEBHOOK, { name: 'Slack', url }, role))).toEqual(['FORBIDDEN']);
    },
  );
});
