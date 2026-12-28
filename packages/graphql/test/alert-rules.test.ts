import { type AlertRule, type Role, SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { deleteDroppedWebhookSecrets, keepWebhookRefs } from '../src/alert-rules.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-712 resolvers over the mock sources (CR-042); the Postgres source, snapshot and
// SecretStore are covered by apps/api/test/alert-rules.int.test.ts.

const [acme] = I.tenant as unknown as [string];
const as = (role: Role, world: World = createMockWorld()) =>
  createStubContext(world, fixedClock(), { ...STUB_PRINCIPAL, tenantId: acme, role });

const FIELDS = 'name errorCodes partnerIds ackOverdue notifyKind emailTo webhookSet';
const LIST = `{ alertRules { ${FIELDS} } }`;
const SET = `mutation ($rules: [AlertRuleInput!]!) {
  setAlertRules(rules: $rules) { rules { ${FIELDS} } errors { field code message } }
}`;
const WEBHOOK = `mutation ($name: String!, $url: String!) {
  setAlertRuleWebhook(name: $name, url: $url) { rules { ${FIELDS} } errors { field code message } }
}`;

const email = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  ackOverdue: true,
  notifyKind: 'EMAIL',
  emailTo: ['ops@example.com'],
  ...extra,
});
const hook = (name: string) => ({ name, errorCodes: ['CHANNEL_AUTH'], notifyKind: 'WEBHOOK' });

interface UserError {
  field: string[];
  code: string;
  message: string;
}
const fields = (errors: UserError[]) => errors.map((e) => [e.code, ...e.field]);

describe('WP-712 AC1 setAlertRules replaces the rules', () => {
  it('REQ-ARC-006 REQ-SEC-008 WP-712 AC1 the list replaces the rules and is audited', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const rules = [
      email('Partner errors', { errorCodes: ['CHANNEL_AUTH'], partnerIds: [I.partner[1]] }),
      hook('Slack'),
    ];
    const { data } = await run(SET, { rules }, ctx);
    const expected = [
      {
        name: 'Partner errors',
        errorCodes: ['CHANNEL_AUTH'],
        partnerIds: [I.partner[1]],
        ackOverdue: true,
        notifyKind: 'EMAIL',
        emailTo: ['ops@example.com'],
        webhookSet: false,
      },
      {
        name: 'Slack',
        errorCodes: ['CHANNEL_AUTH'],
        partnerIds: null,
        ackOverdue: false,
        notifyKind: 'WEBHOOK',
        emailTo: [],
        webhookSet: false,
      },
    ];
    expect(data?.setAlertRules).toEqual({ rules: expected, errors: [] });
    expect((await run(LIST, {}, ctx)).data?.alertRules).toEqual(expected);
    const audit = world.data[acme]?.auditEvents.at(-1);
    expect(audit).toMatchObject({ action: 'setAlertRules', entityType: 'tenant', entityId: acme });
  });
});

describe('WP-712 AC2 invalid rules answer user errors and change nothing', () => {
  const cases: [string, unknown[], string[][]][] = [
    [
      'no condition',
      [{ name: 'x', notifyKind: 'EMAIL', emailTo: ['a@example.com'] }],
      [['CONFIG_INVALID', 'rules', '0']],
    ],
    [
      'an unknown error code',
      [email('x', { errorCodes: ['CHANNEL_AUTH', 'NOPE'] })],
      [['CONFIG_INVALID', 'rules', '0', 'errorCodes', '1']],
    ],
    [
      'more than 50 rules',
      Array.from({ length: 51 }, (_, i) => email(`r${i}`)),
      [['CONFIG_INVALID', 'rules']],
    ],
    [
      'more than 20 recipients',
      [email('x', { emailTo: Array.from({ length: 21 }, (_, i) => `o${i}@example.com`) })],
      [['CONFIG_INVALID', 'rules', '0', 'emailTo']],
    ],
    ['a repeated name', [email('x'), email('x')], [['CONFIG_INVALID', 'rules', '1', 'name']]],
    [
      'recipients on a webhook rule',
      [{ ...hook('x'), emailTo: ['a@example.com'] }],
      [['CONFIG_INVALID', 'rules', '0', 'emailTo']],
    ],
  ];

  it.each(cases)('REQ-CON-003 WP-712 AC2 %s', async (_, rules, expected) => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    const before = (await run(LIST, {}, ctx)).data?.alertRules;
    const audits = world.data[acme]?.auditEvents.length;
    const { data } = await run(SET, { rules }, ctx);
    expect(data?.setAlertRules.rules).toBeNull();
    expect(fields(data?.setAlertRules.errors)).toEqual(expected);
    expect((await run(LIST, {}, ctx)).data?.alertRules).toEqual(before);
    expect(world.data[acme]?.auditEvents.length).toBe(audits);
  });
});

describe('WP-712 AC3 setAlertRuleWebhook', () => {
  it('REQ-CH-004 REQ-SEC-003 WP-712 AC3 shows webhookSet and never the URL', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world);
    await run(SET, { rules: [hook('Slack'), email('Mail')] }, ctx);
    const url = 'https://hooks.example.com/services/T000/B000/do-not-echo';
    const set = await run(WEBHOOK, { name: 'Slack', url }, ctx);
    expect(set.data?.setAlertRuleWebhook.errors).toEqual([]);
    const list = await run(LIST, {}, ctx);
    expect(list.data?.alertRules.map((r: { webhookSet: boolean }) => r.webhookSet)).toEqual([
      true,
      false,
    ]);
    // A replace that keeps the rule's name keeps its webhook.
    const again = await run(SET, { rules: [hook('Slack')] }, ctx);
    expect(again.data?.setAlertRules.rules[0].webhookSet).toBe(true);
    for (const seen of [set, list, again, world.data[acme]?.auditEvents]) {
      expect(JSON.stringify(seen)).not.toContain('do-not-echo');
    }
  });

  it.each([
    ['an unknown rule', 'Nope', 'https://hooks.example.com/x', ['NOT_FOUND', 'name']],
    ['an email rule', 'Mail', 'https://hooks.example.com/x', ['CONFLICT', 'name']],
    ['a value that is not a URL', 'Slack', 'not a url', ['CONFIG_INVALID', 'url']],
    ['an ftp URL', 'Slack', 'ftp://hooks.example.com/x', ['CONFIG_INVALID', 'url']],
  ])('REQ-CON-003 WP-712 AC3 %s is a user error', async (_, name, url, expected) => {
    const ctx = as('admin');
    await run(SET, { rules: [hook('Slack'), email('Mail')] }, ctx);
    const { data } = await run(WEBHOOK, { name, url }, ctx);
    expect(fields(data?.setAlertRuleWebhook.errors)).toEqual([expected]);
    expect(JSON.stringify(data)).not.toContain(url);
  });
});

describe('WP-712 AC5 roles (CR-042 open point 4)', () => {
  it.each(['developer', 'operator', 'viewer'] as const)(
    'REQ-SEC-003 WP-712 AC5 a %s may read alertRules but not change them',
    async (role) => {
      const ctx = as(role);
      expect((await run(LIST, {}, ctx)).errors).toBeUndefined();
      for (const [doc, vars] of [
        [SET, { rules: [email('x')] }],
        [WEBHOOK, { name: 'Overdue acks', url: 'https://hooks.example.com/x' }],
      ] as const) {
        const { errors } = await run(doc, vars, ctx);
        expect(errors?.map((e) => e.extensions.code)).toEqual(['FORBIDDEN']);
      }
    },
  );
});

describe('WP-802 webhook secret clean-up helpers', () => {
  const tenant = '0190a000-0000-7000-8000-00000000000a';
  const hookRule = (name: string, ref?: string): AlertRule => ({
    name,
    on: { ackOverdue: true },
    notify: ref === undefined ? { kind: 'webhook' } : { kind: 'webhook', urlSecretRef: ref },
  });
  const logged = () => {
    const lines: { level: string; message: string; data?: Record<string, unknown> }[] = [];
    const at = (level: string) => (message: string, data?: Record<string, unknown>) =>
      lines.push({ level, message, ...(data ? { data } : {}) });
    return { lines, logger: { info: at('info'), warn: at('warn'), error: at('error') } };
  };

  it('WP-802 AC3 keepWebhookRefs names the rule of each dropped reference', () => {
    const stored = [
      hookRule('Slack', `alert/${tenant}/r1`),
      hookRule('Teams', `alert/${tenant}/r2`),
    ];
    const { dropped } = keepWebhookRefs(stored, [hookRule('Teams')]);
    expect(dropped).toEqual([{ rule: 'Slack', ref: `alert/${tenant}/r1` }]);
  });

  it('WP-802 AC3 AC4 deletes own refs, logs one line per failed delete without the URL, and never throws', async () => {
    const url = 'https://hooks.example.com/services/T0/B0/secret-part-802u';
    const deleted: string[] = [];
    const secrets = {
      async delete(ref: string) {
        if (ref.endsWith('/r2')) {
          throw new SpurError('INTERNAL', `Secrets Manager delete failed for ${url}`);
        }
        deleted.push(ref);
      },
    };
    const { lines, logger } = logged();
    const counts = await deleteDroppedWebhookSecrets(
      secrets,
      tenant.toUpperCase(),
      [
        { rule: 'Slack', ref: `alert/${tenant}/r1` },
        { rule: 'Teams', ref: `alert/${tenant}/r2` },
      ],
      logger,
    );
    expect(counts).toEqual({ deleted: 1, failed: 1, skipped: 0 });
    expect(deleted).toEqual([`alert/${tenant}/r1`]);
    expect(lines).toEqual([
      {
        level: 'error',
        message: 'alert.webhook_secret_delete_failed',
        data: {
          tenantId: tenant.toUpperCase(),
          rule: 'Teams',
          ref: `alert/${tenant}/r2`,
          errorCode: 'INTERNAL',
        },
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain('secret-part-802u');
  });

  it("WP-802 REQ-SEC-003 never deletes a malformed ref or one outside the tenant's alert namespace", async () => {
    const other = '0190a000-0000-7000-8000-00000000000b';
    const deleted: string[] = [];
    const { lines, logger } = logged();
    const counts = await deleteDroppedWebhookSecrets(
      { delete: async (ref) => void deleted.push(ref) },
      tenant,
      [
        { rule: 'A', ref: `alert/${other}/r1` },
        { rule: 'B', ref: `channel/${tenant}/c1` },
        { rule: 'C', ref: `alert/${tenant}x/r1` },
        { rule: 'D', ref: `mock/alert/${tenant}/r1` },
        { rule: 'E', ref: `alert/${tenant}/../${other}/r1` },
        { rule: 'F', ref: `alert/${tenant}/%2e%2e/${other}/r1` },
        { rule: 'G', ref: `alert/${tenant}//r1` },
      ],
      logger,
    );
    expect(deleted).toEqual([]);
    expect(counts).toEqual({ deleted: 0, failed: 0, skipped: 7 });
    expect(lines.map((l) => l.message)).toEqual(Array(7).fill('alert.webhook_secret_ref_foreign'));
  });
});
