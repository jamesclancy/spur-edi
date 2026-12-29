import { createAwsAdapters } from '@spur/adapters-aws';
import { createWebhookEmitter, type WebhookDeps, type WebhookEmitter } from './webhooks.ts';

/**
 * The webhook step of the `aws` indexer (CR-092): subscriptions from the config snapshots, jobs to
 * the `webhook` queue. Undefined while `SPUR_SQS_WEBHOOK_URL` is unset, until WP-813 deploys the
 * queue, so the indexer keeps running as before.
 */
export function awsWebhookEmitter(
  source: Record<string, string | undefined>,
  options: Pick<WebhookDeps, 'clock' | 'metrics' | 'logger'>,
): WebhookEmitter | undefined {
  if (source.SPUR_SQS_WEBHOOK_URL === undefined) return undefined;
  const adapters = createAwsAdapters(source, { clock: options.clock });
  return createWebhookEmitter({
    config: adapters.configSnapshots,
    queue: adapters.queue,
    ...options,
  });
}
