import { randomBytes } from 'node:crypto';
import type { LambdaInvoke } from '@spur/adapters-aws';
import { z } from 'zod';
import { SetupError } from '../target.ts';

// Scenario tenants on the `aws` target (WP-608d, Q-698): the migrate function's `create-tenant`,
// invoked once per scenario through the operator invoke (one attempt, WP-606b), with a new slug,
// the staging runner user's email and a key name. Q-833: the command makes a key only on the
// call that assigns the first admin, so a new tenant is the only way to a key. An answer without
// one fails the scenario's setup and is never retried, since a retry could not make a key either.

/** The name of the admin key create-tenant makes for each scenario tenant. */
export const RUNNER_KEY_NAME = 'Holdout runner';

/** The function's answer (REQ-CON-003): it comes from outside this process. */
const answerSchema = z.object({
  command: z.literal('create-tenant'),
  tenantId: z.uuid(),
  slug: z.string(),
  created: z.boolean(),
  adminAssigned: z.boolean(),
  apiKey: z
    .string()
    .regex(/^spur_[A-Za-z0-9_-]+$/)
    .optional(),
});

/** A new slug per scenario: never one an earlier run or scenario used (Q-830 shape). */
export const newSlug = (): string => `holdout-${randomBytes(8).toString('hex')}`;

export interface TenantCreatorOptions {
  invoke: LambdaInvoke;
  functionName: string;
  runnerEmail: string;
  slug?: () => string;
}

/**
 * Creates one scenario tenant and returns its id and admin key. Each failure is a SetupError
 * whose message is safe for the report: no email, key, slug or function message.
 */
export function tenantCreator(
  options: TenantCreatorOptions,
): (scenario: string) => Promise<{ tenantId: string; key: string; slug: string }> {
  return async (scenario) => {
    const slug = (options.slug ?? newSlug)();
    let answer: Awaited<ReturnType<LambdaInvoke>>;
    try {
      answer = await options.invoke({
        functionName: options.functionName,
        payload: JSON.stringify({
          command: 'create-tenant',
          slug,
          name: `Holdout ${scenario}`.slice(0, 200),
          adminEmail: options.runnerEmail,
          apiKeyName: RUNNER_KEY_NAME,
        }),
      });
    } catch {
      throw new SetupError('the create-tenant invoke failed (check the AWS credentials)');
    }
    if (answer.functionError !== undefined) {
      throw new SetupError('create-tenant was refused (see the migrate function log)');
    }
    let body: unknown;
    try {
      body = JSON.parse(answer.payload);
    } catch {
      body = undefined;
    }
    const parsed = answerSchema.safeParse(body);
    if (!parsed.success) throw new SetupError('create-tenant gave an unexpected answer');
    const r = parsed.data;
    if (!r.created) throw new SetupError('create-tenant found the slug in use: not a new tenant');
    if (!r.adminAssigned || r.apiKey === undefined) {
      // Q-833: the runner user has not signed in on staging, or is not the only one with its email.
      throw new SetupError('create-tenant returned no admin key (has the runner user signed in?)');
    }
    return { tenantId: r.tenantId, key: r.apiKey, slug: r.slug };
  };
}
