import type { AlertRule } from '@spur/domain';
import type { AuditEntry } from './audit.ts';
import type { AlertRuleRec } from './records.ts';

// Tenant alert rules (CR-042), shared by the mock and Postgres sources so both keep webhook
// references and record audit images alike. No helper ever sees a webhook URL.

/** The rule as the API shows it: `webhookSet`, never the reference (REQ-CH-004). */
export function toAlertRuleRec(rule: AlertRule): AlertRuleRec {
  return {
    name: rule.name,
    errorCodes: rule.on.errorCodes ?? null,
    partnerIds: rule.on.partnerIds ?? null,
    ackOverdue: rule.on.ackOverdue === true,
    notifyKind: rule.notify.kind,
    emailTo: rule.notify.kind === 'email' ? rule.notify.to : [],
    webhookSet: rule.notify.kind === 'webhook' && rule.notify.urlSecretRef !== undefined,
  };
}

const refOf = (rule: AlertRule | undefined): string | undefined =>
  rule?.notify.kind === 'webhook' ? rule.notify.urlSecretRef : undefined;

/**
 * `next` with each webhook rule given the stored reference of the rule of the same name in
 * `stored`, and the references that no rule keeps (whose secrets are to be dropped).
 */
export function keepWebhookRefs(
  stored: readonly AlertRule[],
  next: readonly AlertRule[],
): { rules: AlertRule[]; dropped: string[] } {
  const byName = new Map(stored.map((r) => [r.name, r]));
  const rules = next.map((rule): AlertRule => {
    const ref = refOf(byName.get(rule.name));
    return rule.notify.kind === 'webhook' && ref !== undefined
      ? { ...rule, notify: { kind: 'webhook', urlSecretRef: ref } }
      : rule;
  });
  const kept = new Set(rules.map(refOf));
  const dropped = stored.map(refOf).filter((r): r is string => r !== undefined && !kept.has(r));
  return { rules, dropped };
}

/** `setAlertRules` audits the whole list before and after, references included. */
export function alertRulesAudit(
  tenantId: string,
  before: readonly AlertRule[],
  after: readonly AlertRule[],
): AuditEntry {
  return {
    action: 'setAlertRules',
    entityType: 'tenant',
    entityId: tenantId,
    before: { alertRules: [...before] },
    after: { alertRules: [...after] },
  };
}

/** `setAlertRuleWebhook` records the rule and its reference, never the URL (REQ-SEC-003). */
export function alertWebhookAudit(
  tenantId: string,
  rule: string,
  before: string | null,
  after: string,
): AuditEntry {
  return {
    action: 'setAlertRuleWebhook',
    entityType: 'tenant',
    entityId: tenantId,
    before: { rule, urlSecretRef: before },
    after: { rule, urlSecretRef: after },
  };
}
