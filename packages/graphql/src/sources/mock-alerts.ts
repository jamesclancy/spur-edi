import type { ClockLike } from '@spur/domain';
import { newId } from '@spur/domain';
import { alertRulesAudit, alertWebhookAudit, keepWebhookRefs } from '../alert-rules.ts';
import type { TenantData } from '../records.ts';
import type { AlertRulesSource } from './index.ts';

/**
 * Alert rules of the mock world (CR-042). A webhook URL is dropped at once: the mock keeps only
 * a reference, so `webhookSet` shows. Nothing is published.
 */
export function mockAlertRulesSource(
  data: () => TenantData,
  tenantId: string | null,
  clock: ClockLike,
): AlertRulesSource {
  const tenant = tenantId ?? '';
  return {
    list: async () => data().alertRules ?? [],
    async set(next, record) {
      const before = data().alertRules ?? [];
      const { rules } = keepWebhookRefs(before, next);
      await record(alertRulesAudit(tenant, before, rules));
      data().alertRules = rules;
      return { ok: rules };
    },
    async setWebhook(name, _url, record) {
      const rules = data().alertRules ?? [];
      const rule = rules.find((r) => r.name === name);
      if (rule === undefined) {
        return { errors: [{ field: ['name'], code: 'NOT_FOUND', message: 'No such alert rule' }] };
      }
      if (rule.notify.kind !== 'webhook') {
        return {
          errors: [{ field: ['name'], code: 'CONFLICT', message: 'The rule notifies by email' }],
        };
      }
      const before = rule.notify.urlSecretRef ?? null;
      const ref = before ?? `mock/alert/${newId(clock)}`;
      await record(alertWebhookAudit(tenant, name, before, ref));
      rule.notify = { kind: 'webhook', urlSecretRef: ref };
      return { ok: rules };
    },
  };
}
