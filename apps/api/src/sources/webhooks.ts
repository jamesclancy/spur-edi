import { type DestinationPolicy, httpOutDestinationIssues } from '@spur/channels';
import { type TenantTx, withTenant } from '@spur/db';
import { partner } from '@spur/db/schema';
import { newId, type WebhookSubscription } from '@spur/domain';
import {
  type BaseLogger,
  deleteWebhookSecret,
  planDelete,
  planRotate,
  planSetUrl,
  planUpsert,
  type RecordAudit,
  readSecretValue,
  readWebhookDeliveries,
  type SourceResult,
  silentLogger,
  testWebhookJob,
  type UserErrorShape,
  unknownPartners,
  type WebhookPlan,
  type WebhooksSource,
  webhookSecretRef,
} from '@spur/graphql';
import type { JobQueue, SecretStore, TrackingStore } from '@spur/ports';
import { inArray } from 'drizzle-orm';
import { type ConfigArea, changeConfig, refuseIf, tenantOf } from './config-shared.ts';
import { readSettings, writeSettings } from './tenant-settings.ts';

export interface WebhooksDeps extends ConfigArea {
  secrets: SecretStore;
  /** Under runtime `aws` a webhook URL must be `https` (CR-092). */
  httpsOnly: boolean;
  /** The REQ-SEC-012 policy: a literal address it refuses is refused at save. Off when absent. */
  destinations?: DestinationPolicy;
  /** Failed deletes of replaced or removed secret refs are logged here (CR-088). */
  logger?: BaseLogger;
  /** The delivery log's state entries (WP-813). */
  tracking: Pick<TrackingStore, 'getState'>;
  /** Where `sendTest` queues its job; test events are refused when absent. */
  queue?: Pick<JobQueue, 'send'>;
}

/** Replaces the subscriptions only; the row is locked, so other settings are kept. */
async function writeWebhooks(tx: TenantTx, tenant: string, list: WebhookSubscription[]) {
  const { webhooks: _, ...rest } = await readSettings(tx, tenant, { lock: true });
  await writeSettings(tx, tenant, list.length === 0 ? rest : { ...rest, webhooks: list });
}

const urlError = (message: string): UserErrorShape => ({
  field: ['url'],
  code: 'CONFIG_INVALID',
  message,
});

/**
 * Webhook subscriptions in `tenant.settings` for one request's tenant (CR-092). Changes go
 * through `changeConfig`, so each is audited and publishes a snapshot. A URL or secret change
 * writes a new SecretStore value under a new `webhook/<tenant>/<id>` ref as the last step before
 * commit (Q-962), and the replaced ref is deleted after the commit; nothing here logs or returns
 * a URL, and only `rotateSecret` returns the new secret.
 */
export function databaseWebhooksSource(
  deps: WebhooksDeps,
  tenantId: string | null,
): WebhooksSource {
  const tenantKey = () => tenantOf(tenantId).toLowerCase();
  const logger = deps.logger ?? silentLogger;

  /** One change: plans it under the configuration lock, writes, audits and publishes. */
  async function change(
    plan: (tx: TenantTx, list: WebhookSubscription[]) => Promise<SourceResult<WebhookPlan>>,
    field: string[],
    record: RecordAudit,
  ): Promise<SourceResult<WebhookPlan>> {
    let planned: WebhookPlan | undefined;
    const result = await changeConfig(
      deps,
      tenantId,
      async (tx) => {
        const list = (await readSettings(tx, tenantKey(), { lock: true })).webhooks ?? [];
        const outcome = await plan(tx, list);
        if ('errors' in outcome) refuseIf(outcome.errors);
        const ok = (outcome as { ok: WebhookPlan }).ok;
        await writeWebhooks(tx, tenantKey(), ok.list);
        await record(ok.audit, tx);
        planned = ok;
        return ok;
      },
      // Last, so a change that is refused or cannot be audited never stores a value.
      {
        field,
        beforeCommit: async () => {
          if (planned?.put !== undefined)
            await deps.secrets.put(planned.put.ref, planned.put.value);
        },
      },
    );
    // CR-088: after the commit, so a refused change keeps the old value.
    if ('ok' in result && result.ok.drop !== undefined) {
      await deleteWebhookSecret(deps.secrets, tenantKey(), result.ok.drop, logger);
    }
    return result;
  }
  const subscription = (result: SourceResult<WebhookPlan>): SourceResult<WebhookSubscription> =>
    'errors' in result ? result : { ok: result.ok.subscription };
  const freshRef = () => webhookSecretRef(tenantKey(), newId(deps.clock));
  const read = (ref: string) => readSecretValue(deps.secrets, ref);

  return {
    list: () =>
      withTenant(deps.db, tenantOf(tenantId), async (tx) => {
        return (await readSettings(tx, tenantKey())).webhooks ?? [];
      }),

    async upsert(input, record) {
      return subscription(
        await change(
          async (tx, list) => {
            const ids = input.partnerIds ?? [];
            // Row-level security shows only the tenant's partners (REQ-SEC-001).
            const known =
              ids.length === 0
                ? []
                : await tx.select({ id: partner.id }).from(partner).where(inArray(partner.id, ids));
            const foreign = unknownPartners(ids, new Set(known.map((p) => p.id)));
            if (foreign.length > 0) return { errors: foreign };
            return planUpsert(list, input, () => ({
              id: newId(deps.clock),
              secretRef: freshRef(),
            }));
          },
          ['input'],
          record,
        ),
      );
    },

    async setUrl(id, url, record) {
      if (deps.httpsOnly && new URL(url).protocol !== 'https:') {
        return { errors: [urlError('Webhook URLs must use https')] };
      }
      // The save-time check; WP-813 checks REQ-SEC-012 again at connect time.
      const refused =
        deps.destinations === undefined
          ? []
          : httpOutDestinationIssues(deps.destinations, { url, auth: { kind: 'none' } }, 'webhook');
      if (refused.length > 0) return { errors: refused.map((i) => urlError(i.message)) };
      return subscription(
        await change(
          (_, list) => planSetUrl(list, id, url, freshRef(), read, deps.clock.now()),
          ['id'],
          record,
        ),
      );
    },

    async rotateSecret(id, record) {
      const result = await change(
        (_, list) => planRotate(list, id, freshRef(), read, deps.clock.now()),
        ['id'],
        record,
      );
      return 'errors' in result
        ? result
        : { ok: { subscription: result.ok.subscription, secret: result.ok.secret ?? '' } };
    },

    async delete(id, record) {
      return subscription(await change(async (_, list) => planDelete(list, id), ['id'], record));
    },

    async sendTest(id) {
      const found = (await this.list()).find((s) => s.id === id);
      if (found === undefined) {
        return {
          errors: [{ field: ['id'], code: 'NOT_FOUND', message: 'No such webhook subscription' }],
        };
      }
      if (deps.queue === undefined) {
        return {
          errors: [
            { field: ['id'], code: 'UNAVAILABLE', message: 'Test events are not available here' },
          ],
        };
      }
      await deps.queue.send('webhook', [testWebhookJob(tenantOf(tenantId), found, deps.clock)]);
      return { ok: found };
    },

    deliveries: (id, after, limit) =>
      readWebhookDeliveries(deps.tracking, tenantOf(tenantId), id, after, limit),
  };
}
