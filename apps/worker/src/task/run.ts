import { randomUUID } from 'node:crypto';
import { jobMessageSchema } from '@spur/domain';
import { correlationOf, errorFields, type LogSink, withCorrelation } from '@spur/engine';
import type { JobHandler } from '@spur/ports';
import { z } from 'zod';
import { buildLambdaContainer } from '../aws.ts';
import { stdoutLog } from '../stdout.ts';

/** Exit codes of the task (CR-044). */
export const TASK_EXIT = { ok: 0, failed: 1, invalid: 2 } as const;

const envSchema = z.object({
  SPUR_JOB: z.string().transform((text, ctx): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'not JSON' });
      return z.NEVER;
    }
  }),
  /**
   * How often the queue has handed the message out, so the engine ends a job in `error` before
   * the DLQ takes it (section 8). The Pipe passes the SQS attribute; default 1. SPEC-Q-800
   */
  SPUR_JOB_RECEIVE_COUNT: z
    .string()
    .regex(/^[1-9]\d{0,8}$/)
    .transform(Number)
    .default(1),
});

export interface LargeTaskOptions {
  /** Default: the `large` handler of the Lambda container for `SPUR_RUNTIME`. */
  worker?: { large: JobHandler };
  log?: LogSink;
}

/**
 * The `large` task (CR-044): runs the one job in `SPUR_JOB` with the stage handlers the Lambda
 * entries use, and resolves to the exit code: 0 when the job is done (or another run has its
 * lease), 1 when it failed and should run again, 2 when `SPUR_JOB` or the environment is invalid.
 * Logs carry codes and schema paths only, never the job's values or payload text.
 */
export async function runLargeTask(
  env: Record<string, string | undefined>,
  options: LargeTaskOptions = {},
): Promise<number> {
  const sink = options.log ?? stdoutLog;
  const parsed = envSchema.safeParse(env);
  const job = parsed.success ? jobMessageSchema.safeParse(parsed.data.SPUR_JOB) : undefined;
  if (!parsed.success || job === undefined || !job.success) {
    const error = parsed.success ? job?.error : parsed.error;
    const issues = (error?.issues ?? []).map((i) => ({ code: i.code, path: i.path.join('.') }));
    withCorrelation(sink, correlationOf(undefined)).error('task.job_invalid', {
      queue: 'large',
      code: 'CONFIG_INVALID',
      issues,
    });
    return TASK_EXIT.invalid;
  }
  const log = withCorrelation(sink, correlationOf(job.data));
  let close = (): void => {};
  try {
    let worker = options.worker;
    if (worker === undefined) {
      const container = buildLambdaContainer(env, { log: sink });
      if ('close' in container) close = () => container.close();
      worker = container.worker;
    }
    const messageId = randomUUID();
    const failed = await worker.large([
      { messageId, receiveCount: parsed.data.SPUR_JOB_RECEIVE_COUNT, job: job.data },
    ]);
    if (failed.length > 0) {
      log.error('task.failed', { queue: 'large', messageId });
      return TASK_EXIT.failed;
    }
    log.info('task.done', { queue: 'large', messageId });
    return TASK_EXIT.ok;
  } catch (error) {
    // Name and code only: a message can quote payload text.
    const fields = errorFields(error);
    log.error('task.failed', { queue: 'large', ...fields });
    return fields.code === 'CONFIG_INVALID' ? TASK_EXIT.invalid : TASK_EXIT.failed;
  } finally {
    close();
  }
}
