import { type AwsAdapterOptions, createAwsAdapters } from '@spur/adapters-aws';
import {
  createWebhookClient,
  type DestinationResolver,
  destinationPolicyFor,
} from '@spur/channels';
import { SpurError } from '@spur/domain';
import { z } from 'zod';
import { type AlertDeps, type AlertEvaluator, createAlertEvaluator } from './alerts.ts';

const consoleSchema = z.object({
  SPUR_CONSOLE_URL: z.url().refine((u) => new URL(u).protocol === 'https:', 'Must be https'),
});

export interface AwsAlertOptions extends Pick<AlertDeps, 'clock' | 'metrics' | 'logger'> {
  /** Replaces the system resolver of the webhook destination check (tests). */
  resolve?: DestinationResolver;
  /** Emulator endpoints (integration tests only). */
  harness?: AwsAdapterOptions['harness'];
}

/**
 * The alert evaluator of the `aws` indexer (WP-713): rules from the config snapshots, the
 * throttle in the tracking table, webhook URLs from Secrets Manager under the alert prefix
 * (Q-806), email through SES, and webhooks under `destinationPolicyFor('aws', …)` with the
 * operator's `SPUR_CHANNEL_ALLOWED_NETWORKS`, the policy of `http-out` channels (REQ-SEC-012).
 * Problems name the variable, never its value.
 */
export function awsAlertEvaluator(
  source: Record<string, string | undefined>,
  options: AwsAlertOptions,
): AlertEvaluator {
  const parsed = consoleSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new SpurError('CONFIG_INVALID', `Invalid indexer environment: ${problems.join('; ')}`, {
      details: { problems },
    });
  }
  const adapters = createAwsAdapters(source, {
    clock: options.clock,
    ...(options.harness === undefined ? {} : { harness: options.harness }),
  });
  const policy = destinationPolicyFor('aws', adapters.env.SPUR_CHANNEL_ALLOWED_NETWORKS);
  return createAlertEvaluator({
    config: adapters.configSnapshots,
    tracking: adapters.tracking,
    secrets: adapters.secrets,
    mailer: adapters.mailer,
    webhooks: createWebhookClient(
      policy,
      options.resolve === undefined ? {} : { resolve: options.resolve },
    ),
    clock: options.clock,
    metrics: options.metrics,
    logger: options.logger,
    consoleUrl: parsed.data.SPUR_CONSOLE_URL,
  });
}
