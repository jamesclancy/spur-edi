import { type AlertRule, alertRulesSchema } from '@spur/domain';
import { z } from 'zod';
import { toAlertRuleRec } from '../alert-rules.ts';
import { recordAudit } from '../audit.ts';
import { builder } from '../builder.ts';
import type { AlertRuleRec } from '../records.ts';
import type { SourceResult } from '../sources/index.ts';
import { UserError, type UserErrorShape, validate, vocabEnum } from './common.ts';

// Tenant alert rules (section 16, CR-042). Every role reads them; admins set them and their
// webhook URLs (open point 4). The URL is written once and never returned (REQ-CH-004).

const AlertNotifyKindEnum = vocabEnum('AlertNotifyKind', ['email', 'webhook']);

const AlertRuleRef = builder.objectRef<AlertRuleRec>('AlertRule').implement({
  fields: (t) => ({
    name: t.exposeString('name'),
    errorCodes: t.exposeStringList('errorCodes', { nullable: true }),
    partnerIds: t.exposeIDList('partnerIds', { nullable: true }),
    ackOverdue: t.exposeBoolean('ackOverdue'),
    notifyKind: t.expose('notifyKind', { type: AlertNotifyKindEnum }),
    emailTo: t.exposeStringList('emailTo', {
      description: 'Email recipients; empty for webhooks.',
    }),
    webhookSet: t.exposeBoolean('webhookSet', {
      description:
        'True when a webhook URL is stored. The URL is never returned (REQ-CH-004, REQ-SEC-003).',
    }),
  }),
});

const AlertRuleInput = builder.inputType('AlertRuleInput', {
  fields: (t) => ({
    name: t.string({ required: true }),
    errorCodes: t.stringList(),
    partnerIds: t.idList(),
    ackOverdue: t.boolean(),
    notifyKind: t.field({ type: AlertNotifyKindEnum, required: true }),
    emailTo: t.stringList(),
  }),
});

interface AlertRulesShape {
  rules: AlertRuleRec[] | null;
  errors: UserErrorShape[];
}

const AlertRulesPayload = builder.objectRef<AlertRulesShape>('AlertRulesPayload').implement({
  fields: (t) => ({
    rules: t.field({ type: [AlertRuleRef], nullable: true, resolve: (p) => p.rules }),
    errors: t.field({ type: [UserError], resolve: (p) => p.errors }),
  }),
});

type RuleInput = typeof AlertRuleInput.$inferInput;

/** The input in the domain rule's shape, unchecked; `ackOverdue: false` means "left out". */
const toRule = (input: RuleInput) => ({
  name: input.name,
  on: {
    ...(input.errorCodes == null ? {} : { errorCodes: input.errorCodes }),
    ...(input.partnerIds == null ? {} : { partnerIds: input.partnerIds.map(String) }),
    ...(input.ackOverdue === true ? { ackOverdue: true } : {}),
  },
  notify:
    input.notifyKind === 'email' ? { kind: 'email', to: input.emailTo ?? [] } : { kind: 'webhook' },
});

/** A domain issue path (`3.on.errorCodes.1`) as the input's (`rules.3.errorCodes.1`). */
const inputPath = (field: string[]): string[] => {
  const [index, group, ...rest] = field.slice(1);
  if (index === undefined) return ['rules'];
  if (group === 'on') return ['rules', index, ...rest];
  if (group === 'notify') return ['rules', index, 'emailTo', ...rest.slice(1)];
  return ['rules', index, ...(group === undefined ? [] : [group]), ...rest];
};

/** Checks the rules with `alertRulesSchema` (REQ-CON-003); errors name input fields. */
function checkRules(inputs: readonly RuleInput[]): SourceResult<AlertRule[]> {
  const errors: UserErrorShape[] = inputs.flatMap((input, i) =>
    input.notifyKind === 'webhook' && (input.emailTo?.length ?? 0) > 0
      ? [
          {
            field: ['rules', String(i), 'emailTo'],
            code: 'CONFIG_INVALID',
            message: 'Email recipients are for email rules only',
          },
        ]
      : [],
  );
  const checked = validate(alertRulesSchema, inputs.map(toRule), ['rules']);
  if (!checked.ok) {
    errors.push(...checked.errors.map((e) => ({ ...e, field: inputPath(e.field ?? []) })));
  }
  return errors.length > 0 || !checked.ok ? { errors } : { ok: checked.value };
}

// Any http(s) URL here; the source refuses http under runtime `aws` (CR-042). Messages never
// echo the value.
const webhookUrlSchema = z
  .string()
  .max(2048, 'Must be at most 2048 characters')
  .refine((value) => URL.canParse(value), { message: 'Must be a URL', abort: true })
  .refine((value) => /^https?:$/.test(new URL(value).protocol), 'Must be an http or https URL');

const payload = (result: SourceResult<AlertRule[]>): AlertRulesShape =>
  'ok' in result
    ? { rules: result.ok.map(toAlertRuleRec), errors: [] }
    : { rules: null, errors: result.errors };

builder.queryFields((t) => ({
  alertRules: t.field({
    type: [AlertRuleRef],
    resolve: async (_, __, ctx) => (await ctx.sources.alerts.list()).map(toAlertRuleRec),
  }),
}));

builder.mutationFields((t) => ({
  setAlertRules: t.field({
    description:
      "Admin only. Replaces the tenant's alert rules; a webhook rule keeps its stored URL by name.",
    authScopes: { admin: true },
    type: AlertRulesPayload,
    args: { rules: t.arg({ type: [AlertRuleInput], required: true }) },
    resolve: async (_, { rules }, ctx) => {
      const checked = checkRules(rules);
      if ('errors' in checked) return payload(checked);
      return payload(await ctx.sources.alerts.set(checked.ok, recordAudit(ctx)));
    },
  }),
  setAlertRuleWebhook: t.field({
    description: 'Admin only. Stores the webhook URL of the named rule in the SecretStore.',
    authScopes: { admin: true },
    type: AlertRulesPayload,
    args: {
      name: t.arg.string({ required: true }),
      url: t.arg.string({ required: true }),
    },
    resolve: async (_, { name, url }, ctx) => {
      const checked = validate(webhookUrlSchema, url, ['url']);
      if (!checked.ok) return payload({ errors: checked.errors });
      return payload(await ctx.sources.alerts.setWebhook(name, checked.value, recordAudit(ctx)));
    },
  }),
}));
