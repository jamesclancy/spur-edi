import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ALERT_RULE_LIMITS,
  alertRulesSchema,
  auditEventImageSchema,
  auditImage,
  channelSettingsBaseSchema,
  codeListEntryValuesSchemaFor,
  configBundleManifestSchema,
  createChannelSettingsRegistry,
  findSecretKeys,
  isSecretKey,
  JSONB_COLUMN_SCHEMAS,
  MAX_MERGE_BYTES,
  MAX_MERGE_DOCUMENTS,
  mergeBatchCap,
  mergePolicySchema,
  partnerAttributesSchema,
  redactSecrets,
  routeSettingsSchema,
  tenantSettingsSchema,
  unknownPartnerPolicySchema,
} from '../src/config/index.ts';

/** Every jsonb column in the section 7 DDL. */
const SECTION_7_JSONB_COLUMNS = [
  'tenant.settings',
  'membership.scope',
  'partner.attributes',
  'envelope_profile.settings',
  'grammar.body',
  'mapping_test_case.ctx_fixture',
  'code_list_entry.values',
  'channel.settings',
  'route.settings',
  'route_outbound.merge_policy',
  'audit_event.before',
  'audit_event.after',
  'config_bundle.manifest',
];

const PARTNER = '0193f5c0-7d2a-7b3e-9c41-5a6b7c8d9e0f';

/** A valid sample per column; each must parse. */
const SAMPLES: Record<string, Record<string, unknown>> = {
  'tenant.settings': { retention: { payloadDays: 30 } },
  'membership.scope': { partnerIds: [PARTNER], partnerGroupIds: [] },
  'partner.attributes': { duplicateControlNumberPolicy: 'warn' },
  'envelope_profile.settings': { editype: 'x12', senderId: 'ACME' },
  'grammar.body': { root: { name: 'ORDERS' } },
  'mapping_test_case.ctx_fixture': { partner: { code: 'ACME' } },
  'code_list_entry.values': { description: 'Each' },
  'channel.settings': { host: 'sftp.example.com', port: 22 },
  'route.settings': {},
  'route_outbound.merge_policy': { kind: 'window', windowSeconds: 300 },
  'audit_event.before': { name: 'Acme' },
  'audit_event.after': { name: 'Acme', options: [{ a: 1 }] },
  'config_bundle.manifest': { formatVersion: 1, entries: [] },
};

const SECRET_KEYS = ['password', 'privateKey', 'secret', 'token', 'clientSecret', 'api_key'];

describe('jsonb column schemas', () => {
  it('REQ-DB-004 every section 7 jsonb column has a schema', () => {
    expect(Object.keys(JSONB_COLUMN_SCHEMAS).sort()).toEqual([...SECTION_7_JSONB_COLUMNS].sort());
    for (const column of SECTION_7_JSONB_COLUMNS) {
      expect(JSONB_COLUMN_SCHEMAS[column as keyof typeof JSONB_COLUMN_SCHEMAS]).toBeInstanceOf(
        z.ZodType,
      );
    }
  });

  it.each(SECTION_7_JSONB_COLUMNS)('REQ-DB-004 %s accepts its valid sample', (column) => {
    const schema = JSONB_COLUMN_SCHEMAS[column as keyof typeof JSONB_COLUMN_SCHEMAS];
    expect(schema.safeParse(SAMPLES[column]).error).toBeUndefined();
  });

  it.each(SECTION_7_JSONB_COLUMNS.flatMap((c) => SECRET_KEYS.map((k) => [c, k])))(
    'REQ-DB-006 %s rejects a top-level secret-named key %s',
    (column, key) => {
      const schema = JSONB_COLUMN_SCHEMAS[column as keyof typeof JSONB_COLUMN_SCHEMAS];
      expect(schema.safeParse({ ...SAMPLES[column], [key]: 'hunter2' }).success).toBe(false);
    },
  );

  it('REQ-DB-006 open JSON columns reject a nested secret-named key', () => {
    for (const column of [
      'channel.settings',
      'grammar.body',
      'mapping_test_case.ctx_fixture',
      'audit_event.after',
    ] as const) {
      const result = JSONB_COLUMN_SCHEMAS[column].safeParse({ a: [{ b: { sftpPassword: 'x' } }] });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['a', 0, 'b', 'sftpPassword']);
    }
  });

  it('REQ-DB-006 isSecretKey matches secret words in any case and allows secret references', () => {
    for (const key of [
      'password',
      'PASSWORD',
      'private_key',
      'privateKey',
      'accessToken',
      'x-api-key',
      'passphrase',
    ]) {
      expect(isSecretKey(key)).toBe(true);
    }
    for (const key of ['host', 'username', 'urlSecretRef', 'secretRef', 'tokenRef']) {
      expect(isSecretKey(key)).toBe(false);
    }
    expect(findSecretKeys('plain')).toEqual([]);
  });
});

describe('tenant.settings', () => {
  it('REQ-DB-004 accepts retention, ack SLA and alert rules', () => {
    const settings = {
      retention: { payloadDays: 30, metadataDays: 365 },
      defaultAckSlaMinutes: 720,
      alertRules: [
        {
          name: 'Channel problems',
          on: { errorCodes: ['CHANNEL_AUTH', 'CHANNEL_UNREACHABLE'] },
          notify: { kind: 'email', to: ['ops@example.com'] },
        },
        {
          name: 'Overdue acks for Acme',
          on: { partnerIds: [PARTNER], ackOverdue: true },
          notify: { kind: 'webhook', urlSecretRef: 'tenant/slack-webhook' },
        },
      ],
    };
    expect(tenantSettingsSchema.parse(settings)).toEqual(settings);
    expect(tenantSettingsSchema.parse({})).toEqual({});
  });

  it('REQ-DB-004 rejects unknown keys, bad values and empty alert conditions', () => {
    const bad = [
      { unknown: true },
      { retention: { payloadDays: 0 } },
      { retention: { keepForever: true } },
      { defaultAckSlaMinutes: -5 },
      { alertRules: [{ name: 'x', on: {}, notify: { kind: 'email', to: ['ops@example.com'] } }] },
      {
        alertRules: [
          {
            name: 'x',
            on: { errorCodes: ['NOPE'] },
            notify: { kind: 'email', to: ['ops@example.com'] },
          },
        ],
      },
      {
        alertRules: [
          { name: 'x', on: { ackOverdue: true }, notify: { kind: 'email', to: ['nope'] } },
        ],
      },
      {
        alertRules: [
          {
            name: 'x',
            on: { ackOverdue: true },
            notify: { kind: 'webhook', url: 'https://hooks.example.com/abc' },
          },
        ],
      },
    ];
    for (const value of bad) expect(tenantSettingsSchema.safeParse(value).success).toBe(false);
  });
});

describe('WP-712 alert rule limits (CR-042 open point 5)', () => {
  const email = (name: string, to = ['ops@example.com']) => ({
    name,
    on: { ackOverdue: true },
    notify: { kind: 'email', to },
  });

  it('REQ-CON-003 allows 50 rules of 20 recipients and refuses one more of each', () => {
    const recipients = Array.from({ length: 20 }, (_, i) => `ops${i}@example.com`);
    const rules = Array.from({ length: 50 }, (_, i) => email(`r${i}`, recipients));
    expect(ALERT_RULE_LIMITS).toEqual({ rules: 50, recipients: 20 });
    expect(alertRulesSchema.safeParse(rules).success).toBe(true);
    expect(alertRulesSchema.safeParse([...rules, email('r50')]).success).toBe(false);
    const tooMany = [email('r', [...recipients, 'one@example.com'])];
    const issues = alertRulesSchema.safeParse(tooMany).error?.issues ?? [];
    expect(issues.map((i) => i.path)).toEqual([[0, 'notify', 'to']]);
  });

  it('REQ-CON-003 refuses two rules with one name, on the second', () => {
    const issues = alertRulesSchema.safeParse([email('A'), email('B'), email('A')]).error?.issues;
    expect(issues?.map((i) => i.path)).toEqual([[2, 'name']]);
  });

  it('REQ-CH-004 a webhook rule may wait for its URL, and holds only a reference', () => {
    const waiting = { name: 'w', on: { ackOverdue: true }, notify: { kind: 'webhook' } };
    expect(alertRulesSchema.safeParse([waiting]).success).toBe(true);
    expect(tenantSettingsSchema.safeParse({ alertRules: [waiting] }).success).toBe(true);
  });
});

describe('partner.attributes', () => {
  it('REQ-ACK-002 accepts acknowledgement choice, timing and leg; REQ-ENV-004 duplicate policy', () => {
    const values = [
      { acknowledgement: { kind: 'x12-997', ta1: true, when: 'always' } },
      { acknowledgement: { kind: 'x12-999', when: 'on-error', outboundLegId: PARTNER } },
      { acknowledgement: { kind: 'edifact-contrl', level: 'message', when: 'never' } },
      { duplicateControlNumberPolicy: 'error' },
    ];
    for (const v of values) expect(partnerAttributesSchema.parse(v)).toEqual(v);
  });

  it('REQ-ACK-002 rejects unknown kinds, timings and misplaced fields', () => {
    const bad = [
      { acknowledgement: { kind: 'x12-998', when: 'always' } },
      { acknowledgement: { kind: 'x12-997', when: 'sometimes' } },
      { acknowledgement: { kind: 'x12-997', when: 'always', level: 'message' } },
      { acknowledgement: { kind: 'edifact-contrl', when: 'always' } },
      { acknowledgement: { kind: 'edifact-contrl', level: 'message', when: 'always', ta1: true } },
      { duplicateControlNumberPolicy: 'ignore' },
      { ackSla: 10 },
    ];
    for (const v of bad) expect(partnerAttributesSchema.safeParse(v).success).toBe(false);
  });

  it('REQ-ACK-004 CR-032 acknowledgesOurFiles is true, false or absent, apart from acknowledgement', () => {
    const always = { kind: 'x12-997', when: 'always' } as const;
    const values = [
      {},
      { acknowledgesOurFiles: true },
      { acknowledgesOurFiles: false },
      { acknowledgesOurFiles: true, acknowledgement: { ...always, when: 'never' } },
      { acknowledgesOurFiles: false, acknowledgement: always },
    ];
    for (const v of values) expect(partnerAttributesSchema.parse(v)).toEqual(v);
    // No default is written into a partner that leaves the setting out.
    expect(partnerAttributesSchema.parse({ acknowledgement: always })).not.toHaveProperty(
      'acknowledgesOurFiles',
    );
    for (const v of ['true', 1, null, {}]) {
      expect(partnerAttributesSchema.safeParse({ acknowledgesOurFiles: v }).success).toBe(false);
    }
  });
});

describe('route schemas', () => {
  it('REQ-DB-004 route.settings is a strict object', () => {
    expect(routeSettingsSchema.parse({})).toEqual({});
    expect(routeSettingsSchema.safeParse({ anything: 1 }).success).toBe(false);
  });

  it('REQ-DB-004 merge_policy accepts none, per-run and window', () => {
    for (const v of [
      { kind: 'none' },
      { kind: 'per-run' },
      { kind: 'window', windowSeconds: 60 },
    ]) {
      expect(mergePolicySchema.parse(v)).toEqual(v);
    }
  });

  it('REQ-DB-004 merge_policy rejects a window without a positive length and unknown kinds', () => {
    for (const v of [
      { kind: 'window' },
      { kind: 'window', windowSeconds: 0 },
      { kind: 'window', windowSeconds: 86_401 },
      { kind: 'none', windowSeconds: 10 },
      { kind: 'daily' },
    ]) {
      expect(mergePolicySchema.safeParse(v).success).toBe(false);
    }
  });

  it('CR-040 REQ-ENG-040 AC9 merge_policy accepts maxDocuments and maxBytes within the limits', () => {
    for (const v of [
      { kind: 'per-run', maxDocuments: 1 },
      { kind: 'per-run', maxDocuments: 5_000, maxBytes: 41_943_040 },
      { kind: 'window', windowSeconds: 60, maxBytes: 1 },
      { kind: 'window', windowSeconds: 60, maxDocuments: 3, maxBytes: 1000 },
    ]) {
      expect(mergePolicySchema.parse(v)).toEqual(v);
      // Q-009: the jsonb column keeps the keys through a save and a load.
      expect(mergePolicySchema.parse(JSON.parse(JSON.stringify(v)))).toEqual(v);
    }
    expect(MAX_MERGE_DOCUMENTS).toBe(5_000);
    expect(MAX_MERGE_BYTES).toBe(40 * 1024 * 1024);
  });

  it.each([
    [{ kind: 'per-run', maxDocuments: 5_001 }, 'maxDocuments'],
    [{ kind: 'per-run', maxBytes: 41_943_041 }, 'maxBytes'],
    [{ kind: 'per-run', maxDocuments: 0 }, 'maxDocuments'],
    [{ kind: 'window', windowSeconds: 60, maxBytes: 0 }, 'maxBytes'],
    [{ kind: 'per-run', maxDocuments: 2.5 }, 'maxDocuments'],
    [{ kind: 'window', windowSeconds: 60, maxBytes: 100.5 }, 'maxBytes'],
  ] as const)('CR-040 REQ-ENG-040 AC9 merge_policy refuses %j with a field error', (v, field) => {
    const result = mergePolicySchema.safeParse(v);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([[field]]);
  });

  it('CR-040 REQ-ENG-040 AC9 merge_policy refuses the cap on none', () => {
    expect(mergePolicySchema.safeParse({ kind: 'none', maxDocuments: 3 }).success).toBe(false);
    expect(mergePolicySchema.safeParse({ kind: 'none', maxBytes: 3 }).success).toBe(false);
  });

  it('CR-040 REQ-ENG-040 AC9 a leg without the keys means the platform defaults', () => {
    expect(mergeBatchCap({ kind: 'per-run' })).toEqual({
      maxDocuments: MAX_MERGE_DOCUMENTS,
      maxBytes: MAX_MERGE_BYTES,
    });
    expect(mergeBatchCap({ kind: 'window', windowSeconds: 60, maxDocuments: 3 })).toEqual({
      maxDocuments: 3,
      maxBytes: MAX_MERGE_BYTES,
    });
  });

  it('REQ-PRT-001 unknown_partner_policy is error or accept', () => {
    expect(unknownPartnerPolicySchema.options).toEqual(['error', 'accept']);
    expect(unknownPartnerPolicySchema.safeParse('ignore').success).toBe(false);
  });
});

describe('channel.settings', () => {
  const sftp = z.strictObject({ host: z.string(), port: z.int() });

  it('REQ-DB-004 validates with the base schema when no type schema is registered', () => {
    const registry = createChannelSettingsRegistry();
    expect(registry.parse('sftp', { host: 'h', extra: true })).toEqual({ host: 'h', extra: true });
    expect(() => registry.parse('sftp', [])).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    expect(channelSettingsBaseSchema.safeParse('x').success).toBe(false);
  });

  it('REQ-DB-004 validates with a registered type schema', () => {
    const registry = createChannelSettingsRegistry();
    registry.register('sftp', sftp);
    expect(registry.types()).toEqual(['sftp']);
    expect(registry.get('sftp')).toBeDefined();
    expect(registry.get('s3')).toBeUndefined();
    expect(registry.parse('sftp', { host: 'h', port: 22 })).toEqual({ host: 'h', port: 22 });
    expect(() => registry.parse('sftp', { host: 'h' })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });

  it('REQ-DB-006 rejects secret-named keys even when the type schema would allow them', () => {
    const registry = createChannelSettingsRegistry();
    registry.register('loose', z.looseObject({}));
    expect(() => registry.parse('loose', { password: 'x' })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    expect(registry.get('loose')?.safeParse({ token: 'x' }).success).toBe(false);
  });

  it('REQ-DB-004 rejects invalid and duplicate channel types', () => {
    const registry = createChannelSettingsRegistry();
    registry.register('sftp', sftp);
    expect(() => registry.register('sftp', sftp)).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(() => registry.register('Bad Type', sftp)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    expect(() => registry.parse('Bad Type', {})).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});

describe('other jsonb schemas', () => {
  it('REQ-CL-001 code list values accept only the list columns', () => {
    const schema = codeListEntryValuesSchemaFor(['description', 'x12']);
    expect(schema.parse({ description: 'Each', x12: 'EA' })).toEqual({
      description: 'Each',
      x12: 'EA',
    });
    expect(schema.safeParse({ other: 'x' }).success).toBe(false);
    expect(schema.safeParse({ description: 1 }).success).toBe(false);
  });

  it('REQ-DB-004 config bundle manifest needs relative paths and SHA-256 hashes', () => {
    const sha256 = 'a'.repeat(64);
    expect(
      configBundleManifestSchema.safeParse({
        formatVersion: 1,
        entries: [{ path: 'partners/acme.json', sha256 }],
      }).success,
    ).toBe(true);
    for (const entry of [
      { path: '/etc/passwd', sha256 },
      { path: '../x.json', sha256 },
      { path: 'a/../../x.json', sha256 },
      { path: 'a.json', sha256: 'XYZ' },
    ]) {
      expect(
        configBundleManifestSchema.safeParse({ formatVersion: 1, entries: [entry] }).success,
      ).toBe(false);
    }
    expect(configBundleManifestSchema.safeParse({ formatVersion: 2, entries: [] }).success).toBe(
      false,
    );
  });

  it('REQ-DB-006 audit images accept null and drop secret-named keys', () => {
    expect(auditEventImageSchema.parse(null)).toBeNull();
    expect(auditImage(undefined)).toBeNull();
    expect(
      auditImage({
        name: 'sftp',
        settings: { host: 'h', password: 'p' },
        list: [{ token: 't', k: 1 }],
      }),
    ).toEqual({
      name: 'sftp',
      settings: { host: 'h' },
      list: [{ k: 1 }],
    });
    expect(redactSecrets('x')).toBe('x');
  });
});

describe('CR-041 tenant MFA setting', () => {
  it('REQ-SEC-002 CR-041 mfaRequired is an optional boolean; absent means not required', () => {
    expect(tenantSettingsSchema.parse({ mfaRequired: true })).toEqual({ mfaRequired: true });
    expect(tenantSettingsSchema.parse({}).mfaRequired).toBeUndefined();
    for (const value of ['true', 1, null]) {
      expect(tenantSettingsSchema.safeParse({ mfaRequired: value }).success).toBe(false);
    }
  });
});

describe('CR-094 tenant MCP payload access setting', () => {
  it('WP-839 AC1 REQ-MCP-010 CR-094 mcpPayloadAccess is an optional boolean; absent means off', () => {
    expect(tenantSettingsSchema.parse({ mcpPayloadAccess: true })).toEqual({
      mcpPayloadAccess: true,
    });
    expect(tenantSettingsSchema.parse({}).mcpPayloadAccess).toBeUndefined();
    for (const value of ['true', 1, null, 'on']) {
      expect(tenantSettingsSchema.safeParse({ mcpPayloadAccess: value }).success).toBe(false);
    }
  });
});
