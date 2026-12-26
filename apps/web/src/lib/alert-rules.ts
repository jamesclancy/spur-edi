import { alertRulesSchema } from '@spur/domain';
import type { FormUserError } from '@spur/ui';
import type { AlertRuleInput, AlertRulesQuery } from '../gql/graphql';

// The alert rules screen's form logic (CR-042): rows to inputs, form values to an input, and
// the API's own rule schema for messages before anything is sent.

export type AlertRuleRow = AlertRulesQuery['alertRules'][number];

/** The row as `setAlertRules` takes it; a webhook rule keeps its URL by name on the server. */
export function toInput(row: AlertRuleRow): AlertRuleInput {
  return {
    name: row.name,
    errorCodes: row.errorCodes ?? null,
    partnerIds: row.partnerIds ?? null,
    ackOverdue: row.ackOverdue,
    notifyKind: row.notifyKind,
    emailTo: row.notifyKind === 'EMAIL' ? row.emailTo : null,
  };
}

/** Comma or line separated values, trimmed; none gives null ("any"). */
export function listOf(value: string): string[] | null {
  const items = value
    .split(/[\n,]/)
    .map((v) => v.trim())
    .filter((v) => v !== '');
  return items.length === 0 ? null : items;
}

/** The rule form's fields as an input. */
export function formInput(data: FormData): AlertRuleInput {
  const notifyKind = data.get('notifyKind') === 'WEBHOOK' ? 'WEBHOOK' : 'EMAIL';
  return {
    name: String(data.get('name') ?? '').trim(),
    errorCodes: listOf(String(data.get('errorCodes') ?? '')),
    partnerIds: listOf(String(data.get('partnerIds') ?? '')),
    ackOverdue: data.get('ackOverdue') === 'on',
    notifyKind,
    emailTo: notifyKind === 'EMAIL' ? listOf(String(data.get('emailTo') ?? '')) : null,
  };
}

/** Form field of a domain issue path: `on.errorCodes.1` is `errorCodes`, `notify.to` `emailTo`. */
function fieldOf(path: readonly PropertyKey[]): string | null {
  const [group, name] = path.map(String);
  if (group === 'on') return name ?? null;
  if (group === 'notify') return 'emailTo';
  return group ?? null;
}

/**
 * Problems with `rule` at `index` of `rules`, checked with the API's `alertRulesSchema`, as
 * form errors whose field is the form field (null for the whole rule or list).
 */
export function ruleErrors(rules: readonly AlertRuleInput[], index: number): FormUserError[] {
  const domain = rules.map((r) => ({
    name: r.name,
    on: {
      ...(r.errorCodes ? { errorCodes: r.errorCodes } : {}),
      ...(r.partnerIds ? { partnerIds: r.partnerIds } : {}),
      ...(r.ackOverdue ? { ackOverdue: true } : {}),
    },
    notify: r.notifyKind === 'EMAIL' ? { kind: 'email', to: r.emailTo ?? [] } : { kind: 'webhook' },
  }));
  const parsed = alertRulesSchema.safeParse(domain);
  if (parsed.success) return [];
  return parsed.error.issues
    .filter((i) => i.path.length === 0 || i.path[0] === index)
    .map((i) => ({
      field: i.path.length === 0 ? null : [fieldOf(i.path.slice(1)) ?? 'rule'],
      code: 'CONFIG_INVALID',
      message: i.message,
    }));
}

/** API user errors on `rules.<index>.<field>` as form errors of that rule. */
export function serverErrors(errors: readonly FormUserError[], index: number): FormUserError[] {
  return errors
    .filter((e) => e.field == null || e.field.length < 2 || e.field[1] === String(index))
    .map((e) => {
      const field = e.field?.[2];
      return { ...e, field: field === undefined ? null : [field] };
    });
}
