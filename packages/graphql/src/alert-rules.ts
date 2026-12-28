import type { AlertRule } from '@spur/domain';
import type { AuditEntry } from './audit.ts';
import type { BaseLogger } from './log.ts';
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

/** A webhook reference no rule keeps, with the name of the stored rule that held it. */
export interface DroppedWebhook {
  rule: string;
  ref: string;
}

/**
 * `next` with each webhook rule given the stored reference of the rule of the same name in
 * `stored`, and the references that no rule keeps (whose secrets are to be dropped).
 */
export function keepWebhookRefs(
  stored: readonly AlertRule[],
  next: readonly AlertRule[],
): { rules: AlertRule[]; dropped: DroppedWebhook[] } {
  const byName = new Map(stored.map((r) => [r.name, r]));
  const rules = next.map((rule): AlertRule => {
    const ref = refOf(byName.get(rule.name));
    return rule.notify.kind === 'webhook' && ref !== undefined
      ? { ...rule, notify: { kind: 'webhook', urlSecretRef: ref } }
      : rule;
  });
  const kept = new Set(rules.map(refOf));
  const dropped = stored.flatMap((rule) => {
    const ref = refOf(rule);
    return ref !== undefined && !kept.has(ref) ? [{ rule: rule.name, ref }] : [];
  });
  return { rules, dropped };
}

/**
 * The secret ref format every SecretStore adapter accepts: lower-case words joined by single
 * `-` or `/`, so no `.`, `%` or `//` (defence in depth for the tenant guard below).
 */
const SECRET_REF = /^[a-z0-9]+(?:[-/][a-z0-9]+)*$/;

/** The error code of a failed delete, for the log line; never its message (REQ-SEC-003). */
function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

/**
 * WP-802 (CR-088): deletes the webhook URL secrets of removed rules, once the change has
 * committed. Only well-formed references in the tenant's own `alert/<tenant>/` namespace are
 * deleted, so a stored reference can never reach another tenant's secret. A failed delete never fails the
 * change: it writes one log line with the rule name and reference, never a URL, and is counted.
 */
export async function deleteDroppedWebhookSecrets(
  secrets: { delete(ref: string): Promise<void> },
  tenantId: string,
  dropped: readonly DroppedWebhook[],
  logger: BaseLogger,
): Promise<{ deleted: number; failed: number; skipped: number }> {
  const own = `alert/${tenantId.toLowerCase()}/`;
  const counts = { deleted: 0, failed: 0, skipped: 0 };
  await Promise.all(
    dropped.map(async ({ rule, ref }) => {
      if (!ref.startsWith(own) || ref.length > 200 || !SECRET_REF.test(ref)) {
        counts.skipped += 1;
        logger.warn('alert.webhook_secret_ref_foreign', { tenantId, rule, ref });
        return;
      }
      try {
        await secrets.delete(ref);
        counts.deleted += 1;
      } catch (error) {
        counts.failed += 1;
        logger.error('alert.webhook_secret_delete_failed', {
          tenantId,
          rule,
          ref,
          errorCode: failureCode(error),
        });
      }
    }),
  );
  return counts;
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
