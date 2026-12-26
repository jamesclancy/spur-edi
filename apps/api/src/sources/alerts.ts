import { type DestinationPolicy, httpOutDestinationIssues } from '@spur/channels';
import { type TenantTx, validateJsonb, withTenant } from '@spur/db';
import { tenant as tenantTable } from '@spur/db/schema';
import { type AlertRule, newId, SpurError, tenantSettingsSchema } from '@spur/domain';
import {
  type AlertRulesSource,
  alertRulesAudit,
  alertWebhookAudit,
  keepWebhookRefs,
  type UserErrorShape,
} from '@spur/graphql';
import type { SecretStore } from '@spur/ports';
import {
  type ConfigArea,
  changeConfig,
  conflict,
  noSuch,
  refuseIf,
  tenantOf,
} from './config-shared.ts';

export interface AlertRulesDeps extends ConfigArea {
  secrets: SecretStore;
  /** Under runtime `aws` a webhook URL must be `https` (CR-042). */
  httpsOnly: boolean;
  /**
   * The REQ-SEC-012 destination policy (enforced under `aws`): a literal webhook address it
   * refuses is refused at save, as for `http-out` channels. Off when absent.
   */
  destinations?: DestinationPolicy;
}

/**
 * The tenant's own row, through row-level security: `withTenant` shows and changes only that
 * row (REQ-DB-001), and the id is checked as well, so a policy fault can never reach another.
 */
async function readSettings(tx: TenantTx, tenant: string) {
  const rows = await tx
    .select({ id: tenantTable.id, settings: tenantTable.settings })
    .from(tenantTable);
  const own = rows.length === 1 && rows[0]?.id === tenant ? rows[0] : undefined;
  if (own === undefined) throw new SpurError('INTERNAL', 'The tenant row is not visible');
  return tenantSettingsSchema.parse(own.settings ?? {});
}

async function writeRules(tx: TenantTx, tenant: string, rules: AlertRule[]): Promise<void> {
  const { alertRules: _, ...rest } = await readSettings(tx, tenant);
  const settings = rules.length === 0 ? rest : { ...rest, alertRules: rules };
  const written = await tx
    .update(tenantTable)
    .set(validateJsonb(tenantTable, { settings }))
    .returning({ id: tenantTable.id });
  // Throwing rolls the transaction back, whatever the update reached.
  if (written.length !== 1 || written[0]?.id !== tenant) {
    throw new SpurError('INTERNAL', 'The tenant settings update reached other rows');
  }
}

// SPEC-Q-806: alert webhook URLs live in their own `alert/` ref namespace.
const webhookRef = (tenant: string, clock: ConfigArea['clock']) =>
  `alert/${tenant}/${newId(clock)}`;

const httpsRequired: UserErrorShape = {
  field: ['url'],
  code: 'CONFIG_INVALID',
  message: 'Webhook URLs must use https',
};

/**
 * Alert rules in `tenant.settings` for one request's tenant (CR-042). Changes go through
 * `changeConfig`, so each one is audited and publishes a snapshot. Webhook URLs go only to the
 * SecretStore under `alert/<tenant>/<id>` (REQ-CH-004); nothing here logs or returns one.
 */
export function databaseAlertRulesSource(
  deps: AlertRulesDeps,
  tenantId: string | null,
): AlertRulesSource {
  const tenantKey = () => tenantOf(tenantId).toLowerCase();
  return {
    list: () =>
      withTenant(deps.db, tenantOf(tenantId), async (tx) => {
        return (await readSettings(tx, tenantKey())).alertRules ?? [];
      }),

    async set(next, record) {
      let dropped: string[] = [];
      return changeConfig(
        deps,
        tenantId,
        async (tx) => {
          const before = (await readSettings(tx, tenantKey())).alertRules ?? [];
          const kept = keepWebhookRefs(before, next);
          dropped = kept.dropped;
          await writeRules(tx, tenantKey(), kept.rules);
          await record(alertRulesAudit(tenantKey(), before, kept.rules), tx);
          return kept.rules;
        },
        {
          field: ['rules'],
          // SPEC-Q-805: the SecretStore port cannot delete, so a removed rule's URL is replaced
          // by an empty value. Last, so a refused change leaves every URL in place.
          beforeCommit: () => Promise.all(dropped.map((ref) => deps.secrets.put(ref, {}))),
        },
      );
    },

    async setWebhook(name, url, record) {
      if (deps.httpsOnly && new URL(url).protocol !== 'https:') return { errors: [httpsRequired] };
      // The save-time check of CR-038 section 3; the connect-time check (DNS) is WP-713's.
      const refused =
        deps.destinations === undefined
          ? []
          : httpOutDestinationIssues(deps.destinations, { url, auth: { kind: 'none' } });
      if (refused.length > 0) {
        return {
          errors: refused.map((issue) => ({
            field: ['url'],
            code: 'CONFIG_INVALID',
            message: issue.message,
          })),
        };
      }
      let ref = '';
      return changeConfig(
        deps,
        tenantId,
        async (tx) => {
          const rules = (await readSettings(tx, tenantKey())).alertRules ?? [];
          const rule = rules.find((r) => r.name === name);
          if (rule === undefined) refuseIf([noSuch(['name'], 'alert rule')]);
          const { notify } = rule as AlertRule;
          if (notify.kind !== 'webhook') {
            refuseIf([conflict(['name'], 'The rule notifies by email')]);
          }
          const before = notify.kind === 'webhook' ? (notify.urlSecretRef ?? null) : null;
          ref = before ?? webhookRef(tenantKey(), deps.clock);
          const after = rules.map(
            (r): AlertRule =>
              r.name === name ? { ...r, notify: { kind: 'webhook', urlSecretRef: ref } } : r,
          );
          await writeRules(tx, tenantKey(), after);
          await record(alertWebhookAudit(tenantKey(), name, before, ref), tx);
          return after;
        },
        // Last, so a change that is refused or cannot be audited never replaces a stored URL.
        { field: ['name'], beforeCommit: () => deps.secrets.put(ref, { url }) },
      );
    },
  };
}
