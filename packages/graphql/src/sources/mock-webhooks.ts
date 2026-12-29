import { type ClockLike, newId, type WebhookSecretValue } from '@spur/domain';
import type { TenantData } from '../records.ts';
import {
  planDelete,
  planRotate,
  planSetUrl,
  planUpsert,
  unknownPartners,
  type WebhookPlan,
  webhookSecretRef,
} from '../webhooks.ts';
import type { RecordAudit, SourceResult, WebhooksSource } from './index.ts';

/** The mock world's SecretStore for webhook values, beside (never inside) the tenant data. */
const mockSecrets = new WeakMap<TenantData, Map<string, WebhookSecretValue>>();

/** Webhook subscriptions of the mock world (CR-092). Nothing is published or delivered. */
export function mockWebhooksSource(
  data: () => TenantData,
  tenantId: string | null,
  clock: ClockLike,
): WebhooksSource {
  const tenant = (tenantId ?? '').toLowerCase();
  const secrets = () => {
    const found = mockSecrets.get(data()) ?? new Map<string, WebhookSecretValue>();
    mockSecrets.set(data(), found);
    return found;
  };
  const read = async (ref: string) => secrets().get(ref) ?? {};
  const apply = async (
    planned: SourceResult<WebhookPlan>,
    record: RecordAudit,
  ): Promise<SourceResult<WebhookPlan>> => {
    if ('errors' in planned) return planned;
    const plan = planned.ok;
    await record(plan.audit);
    data().webhooks = plan.list;
    if (plan.put !== undefined) secrets().set(plan.put.ref, plan.put.value);
    if (plan.drop !== undefined && plan.drop !== plan.put?.ref) secrets().delete(plan.drop);
    return planned;
  };
  const subscription = (result: SourceResult<WebhookPlan>) =>
    'errors' in result ? result : { ok: result.ok.subscription };
  const list = () => data().webhooks ?? [];
  const freshRef = () => webhookSecretRef(tenant, newId(clock));
  return {
    list: async () => list(),
    async upsert(input, record) {
      const known = new Set(data().partners.map((p) => p.id));
      const foreign = unknownPartners(input.partnerIds, known);
      if (foreign.length > 0) return { errors: foreign };
      const plan = planUpsert(list(), input, () => ({ id: newId(clock), secretRef: freshRef() }));
      return subscription(await apply(plan, record));
    },
    async setUrl(id, url, record) {
      const plan = await planSetUrl(list(), id, url, freshRef(), read, clock.now());
      return subscription(await apply(plan, record));
    },
    async rotateSecret(id, record) {
      const result = await apply(
        await planRotate(list(), id, freshRef(), read, clock.now()),
        record,
      );
      return 'errors' in result
        ? result
        : { ok: { subscription: result.ok.subscription, secret: result.ok.secret ?? '' } };
    },
    async delete(id, record) {
      return subscription(await apply(planDelete(list(), id), record));
    },
    async sendTest(id) {
      const found = list().find((s) => s.id === id);
      return found === undefined
        ? {
            errors: [{ field: ['id'], code: 'NOT_FOUND', message: 'No such webhook subscription' }],
          }
        : { ok: found };
    },
    // The mock world keeps no delivery log.
    deliveries: async () => ({ items: [], endCursor: null, hasNextPage: false }),
  };
}
