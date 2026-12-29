import { describe, expect, it } from 'vitest';
import {
  tenantSettingsSchema,
  WEBHOOK_LIMITS,
  webhookSecretValueSchema,
  webhookSubscriptionSchema,
} from '../src/index.ts';

const TENANT = '0190a000-0000-7000-8000-00000000000a';
const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const sub = (n: number, extra: Record<string, unknown> = {}) => ({
  id: id(n),
  name: `Hook ${n}`,
  events: ['sent', 'acknowledged'],
  includeTest: false,
  active: true,
  secretRef: `webhook/${TENANT}/${id(1000 + n)}`,
  urlSet: false,
  ...extra,
});

describe('WP-811 domain schema for webhook subscriptions (CR-092)', () => {
  it('REQ-API-016 WP-811 AC1 tenant settings keep subscriptions with filters', () => {
    const webhooks = [
      sub(1, {
        partnerIds: [id(7)],
        messageTypes: ['INVOIC'],
        rotationEndsAt: '2026-12-30T00:00:00Z',
      }),
    ];
    expect(tenantSettingsSchema.parse({ webhooks })).toEqual({ webhooks });
  });

  it.each([
    ['no events', { events: [] }],
    ['an unknown event', { events: ['discarded'] }],
    ['a repeated event', { events: ['sent', 'sent'] }],
    ['an empty partner filter', { partnerIds: [] }],
    ['a URL in settings', { url: 'https://hooks.example.com/x' }],
    ['a signing secret in settings', { secret: 'abc' }],
    ['a ref of another namespace', { secretRef: `alert/${TENANT}/${id(9)}` }],
    ['a ref with a path step', { secretRef: `webhook/${TENANT}/../${id(9)}` }],
  ])('REQ-SEC-003 WP-811 AC1 refuses %s', (_, extra) => {
    expect(webhookSubscriptionSchema.safeParse(sub(1, extra)).success).toBe(false);
    expect(tenantSettingsSchema.safeParse({ webhooks: [sub(1, extra)] }).success).toBe(false);
  });

  it('REQ-API-016 WP-811 AC5 at most 20 subscriptions, ids unique', () => {
    const twenty = Array.from({ length: WEBHOOK_LIMITS.subscriptions }, (_, i) => sub(i + 1));
    expect(tenantSettingsSchema.safeParse({ webhooks: twenty }).success).toBe(true);
    expect(tenantSettingsSchema.safeParse({ webhooks: [...twenty, sub(21)] }).success).toBe(false);
    expect(tenantSettingsSchema.safeParse({ webhooks: [sub(1), sub(1)] }).success).toBe(false);
  });

  it('REQ-SEC-017 WP-811 AC3 the secret value holds the URL and up to two secrets', () => {
    const value = {
      url: 'https://hooks.example.com/x',
      secret: 'a'.repeat(43),
      previousSecret: 'b'.repeat(43),
      previousSecretEndsAt: '2026-12-30T00:00:00.000Z',
    };
    expect(webhookSecretValueSchema.parse(value)).toEqual(value);
    expect(webhookSecretValueSchema.safeParse({ token: 'x' }).success).toBe(false);
  });
});
