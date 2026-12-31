// The `provider-reconcile` Lambda entry (WP-810b, Q-1067c): re-applies every tenant identity
// provider to the console app client after an auth-stack deploy (an EventBridge rule on the
// stack's status change, SPEC-Q-1085) and every 15 minutes as a backstop (SPEC-Q-1083). It runs
// in the application subnets with the API's database access through RDS Proxy, as `import` does.
import { type DatabaseUrlOptions, openWithDatabaseSecret } from '@spur/adapters-aws';
import type { Logger } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import { z } from 'zod';
import { databaseEnvSchema } from './lambda.ts';
import type { ReconcileResult } from './provider-reconcile.ts';
import { buildReconcileWorker, type ReconcileWorker, stdoutLogger } from './wiring.ts';

/** SPEC-Q-1085: the auth-stack statuses after which CloudFormation has rewritten the client. */
export const RECONCILE_STACK_STATUSES = ['UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'] as const;

/** The input the backstop schedule sends (infra/cdk `api-stack.ts` writes the same literal). */
export const RECONCILE_SCHEDULE_EVENT = {
  source: 'spur.identity-provider-reconcile',
  'detail-type': 'Scheduled Reconcile',
} as const;

const envSchema = databaseEnvSchema.extend({
  SPUR_RUNTIME: z.literal('aws'),
  SPUR_AWS_REGION: z.string().min(1),
  SPUR_COGNITO_USER_POOL_ID: z.string().min(1),
  SPUR_COGNITO_CONSOLE_CLIENT_ID: z.string().min(1),
  /** The auth stack's name: a status change of any other stack is ignored. */
  SPUR_AUTH_STACK_NAME: z.string().min(1),
});

const stackEventSchema = z.object({
  source: z.literal('aws.cloudformation'),
  'detail-type': z.literal('CloudFormation Stack Status Change'),
  detail: z.object({
    'stack-id': z.string(),
    'status-details': z.object({ status: z.enum(RECONCILE_STACK_STATUSES) }),
  }),
});

const scheduleEventSchema = z.object({
  source: z.literal(RECONCILE_SCHEDULE_EVENT.source),
  'detail-type': z.literal(RECONCILE_SCHEDULE_EVENT['detail-type']),
});

/** The auth stack's name in a CloudFormation stack ARN (`...:stack/<name>/<id>`), or null. */
const stackNameOf = (stackId: string): string | null =>
  /:stack\/([^/]+)\//.exec(stackId)?.[1] ?? null;

/**
 * What woke the function: `stack` or `schedule`, or null for anything else (another source,
 * another stack, another status). The event body is otherwise ignored: the reconcile is the
 * same whatever woke it.
 */
export function reconcileTrigger(
  event: unknown,
  authStackName: string,
): 'stack' | 'schedule' | null {
  if (scheduleEventSchema.safeParse(event).success) return 'schedule';
  const stack = stackEventSchema.safeParse(event);
  if (!stack.success) return null;
  return stackNameOf(stack.data.detail['stack-id']) === authStackName ? 'stack' : null;
}

export interface ReconcileLambdaOptions {
  logger?: Logger;
  /** Builds the worker from the database URL; default `buildReconcileWorker` on Cognito. */
  build?: (databaseUrl: string, logger: Logger) => ReconcileWorker;
  /** The Secrets Manager client that reads the database secret; default the SDK's. */
  secrets?: DatabaseUrlOptions['client'];
}

/**
 * The `provider-reconcile` handler for one environment. At start it checks the environment; the
 * first accepted event reads the application secret and opens the pool (Q-692), later events
 * reuse it. A run with a failed provider rejects, so Lambda counts an error and the
 * `identity-provider-reconcile` alarm fires.
 */
export function createReconcileLambda(
  source: Record<string, string | undefined>,
  options: ReconcileLambdaOptions = {},
): (event: unknown) => Promise<ReconcileResult | { ignored: true }> {
  if (source.SPUR_DATABASE_URL !== undefined) {
    // Q-692: the URL holds the password; under `aws` it comes from the secret only.
    throw new SpurError(
      'CONFIG_INVALID',
      'SPUR_DATABASE_URL is not allowed in the provider-reconcile function',
      { details: { variable: 'SPUR_DATABASE_URL' } },
    );
  }
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new SpurError(
      'CONFIG_INVALID',
      `Invalid provider-reconcile environment: ${problems.join('; ')}`,
      { details: { problems } },
    );
  }
  const env = parsed.data;
  const logger = options.logger ?? stdoutLogger;
  const build =
    options.build ??
    ((databaseUrl: string, log: Logger) =>
      buildReconcileWorker(
        {
          databaseUrl,
          region: env.SPUR_AWS_REGION,
          userPoolId: env.SPUR_COGNITO_USER_POOL_ID,
          clientId: env.SPUR_COGNITO_CONSOLE_CLIENT_ID,
        },
        log,
      ));
  const urlOptions: DatabaseUrlOptions = {
    region: env.SPUR_AWS_REGION,
    logger,
    ...(options.secrets === undefined ? {} : { client: options.secrets }),
    ...(env.SPUR_DATABASE_CA_FILE === undefined ? {} : { sslRootCert: env.SPUR_DATABASE_CA_FILE }),
  };

  let current: Promise<ReconcileWorker> | undefined;
  const ready = (): Promise<ReconcileWorker> => {
    if (current === undefined) {
      const opening = openWithDatabaseSecret(
        env.SPUR_DATABASE_SECRET_ARN,
        env.SPUR_DATABASE_HOST,
        async (url) => {
          const worker = build(url, logger);
          try {
            await worker.pool.query('select 1');
          } catch (error) {
            await worker.close().catch(() => undefined);
            throw error;
          }
          return worker;
        },
        urlOptions,
      );
      current = opening;
      opening.catch(() => {
        if (current === opening) current = undefined;
      });
    }
    return current;
  };

  return async (event) => {
    const trigger = reconcileTrigger(event, env.SPUR_AUTH_STACK_NAME);
    if (trigger === null) {
      logger.info('identity_provider.reconcile_ignored', {});
      return { ignored: true };
    }
    logger.info('identity_provider.reconcile_started', { trigger });
    const worker = await ready();
    return worker.reconcile();
  };
}

let entry: ((event: unknown) => Promise<unknown>) | undefined;

/** The Lambda handler: built from `process.env` on the first invocation of the container. */
export const handler = (event: unknown): Promise<unknown> => {
  entry ??= createReconcileLambda(process.env);
  return entry(event);
};
