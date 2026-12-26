import {
  CreateScheduleCommand,
  type CreateScheduleCommandInput,
  DeleteScheduleCommand,
  type SchedulerClient,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import { errorSummary, type Logger, silentLogger } from '@spur/adapters-local';
import { jobMessageSchema, SpurError } from '@spur/domain';
import type { Job, ScheduleStore } from '@spur/ports';
import { z } from 'zod';
import { awsErrorInfo, classifyAwsError } from './aws-errors.ts';
import { scheduleNameOf, toSchedulerCron } from './scheduler-cron.ts';

/** EventBridge Scheduler allows at most 512 characters in a description. */
const MAX_DESCRIPTION = 512;

const arn = z.string().regex(/^arn:aws[a-z-]*:[a-z0-9-]+:/, 'An ARN');

const optionsSchema = z.object({
  /** Schedule group the store owns (WP-602). */
  groupName: z.string().regex(/^[0-9A-Za-z_.-]{1,64}$/),
  /** ARN of the `ingest` queue each schedule sends its job to. */
  ingestQueueArn: arn,
  /** Role EventBridge Scheduler assumes to send to the queue. */
  roleArn: arn,
});

export interface EventBridgeScheduleStoreOptions extends z.infer<typeof optionsSchema> {
  client: SchedulerClient;
  logger?: Logger;
}

/** What the store keeps in a schedule's description, so a reader can recover the port values. */
export const scheduleDescriptionSchema = z.object({ id: z.string(), cron: z.string() });

const isTimeZone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const entrySchema = z.object({
  id: z.string().min(1).max(200),
  // Bounds the description (512 characters at most) together with the id.
  cron: z.string().min(1).max(200),
  timezone: z.string().min(1).refine(isTimeZone, 'Unknown IANA time zone'),
  target: jobMessageSchema,
});

/**
 * ScheduleStore on EventBridge Scheduler (section 4 Scheduler row). Each schedule sends its target
 * job, as the JSON body the SQS consumer reads, to the `ingest` queue at each tick of its cron in
 * its IANA time zone, like the local `CronScheduleStore`.
 */
export class EventBridgeScheduleStore implements ScheduleStore {
  readonly #client: SchedulerClient;
  readonly #options: z.infer<typeof optionsSchema>;
  readonly #logger: Logger;

  constructor(options: EventBridgeScheduleStoreOptions) {
    const parsed = optionsSchema.safeParse(options);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', 'Invalid EventBridge schedule store options', {
        details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    this.#client = options.client;
    this.#options = parsed.data;
    this.#logger = options.logger ?? silentLogger;
  }

  /** The Scheduler request for one schedule; validates every input first (REQ-CON-003). */
  scheduleInput(
    id: string,
    cron: string,
    timezone: string,
    target: Job,
  ): CreateScheduleCommandInput {
    const parsed = entrySchema.safeParse({ id, cron, timezone, target });
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', `Invalid schedule: ${z.prettifyError(parsed.error)}`, {
        details: { id },
      });
    }
    const Description = JSON.stringify({ id, cron });
    if (Description.length > MAX_DESCRIPTION) {
      throw new SpurError('CONFIG_INVALID', 'Schedule id and cron are too long for Scheduler', {
        details: { id },
      });
    }
    return {
      Name: scheduleNameOf(id),
      GroupName: this.#options.groupName,
      Description,
      ScheduleExpression: toSchedulerCron(cron),
      ScheduleExpressionTimezone: parsed.data.timezone,
      FlexibleTimeWindow: { Mode: 'OFF' },
      State: 'ENABLED',
      Target: {
        Arn: this.#options.ingestQueueArn,
        RoleArn: this.#options.roleArn,
        Input: JSON.stringify(parsed.data.target),
      },
    };
  }

  async upsert(id: string, cron: string, timezone: string, target: Job): Promise<void> {
    const input = this.scheduleInput(id, cron, timezone, target);
    try {
      await this.#write(input);
    } catch (error) {
      throw this.#failure('upsert', id, error);
    }
    this.#logger.info('schedule.upserted', { scheduleId: id, name: input.Name });
  }

  /** Update first, as most upserts replace; create when absent, update if a create raced. */
  async #write(input: CreateScheduleCommandInput): Promise<void> {
    try {
      await this.#client.send(new UpdateScheduleCommand(input));
      return;
    } catch (error) {
      if (awsErrorInfo(error).name !== 'ResourceNotFoundException') throw error;
    }
    try {
      await this.#client.send(new CreateScheduleCommand(input));
    } catch (error) {
      if (awsErrorInfo(error).name !== 'ConflictException') throw error;
      await this.#client.send(new UpdateScheduleCommand(input));
    }
  }

  async remove(id: string): Promise<void> {
    const Name = scheduleNameOf(id);
    try {
      await this.#client.send(
        new DeleteScheduleCommand({ Name, GroupName: this.#options.groupName }),
      );
    } catch (error) {
      if (awsErrorInfo(error).name === 'ResourceNotFoundException') return;
      throw this.#failure('remove', id, error);
    }
    this.#logger.info('schedule.removed', { scheduleId: id, name: Name });
  }

  #failure(operation: string, id: string, error: unknown): SpurError {
    const mapped = classifyAwsError('EventBridge Scheduler', operation, error, { scheduleId: id });
    this.#logger.error('schedule.failed', {
      scheduleId: id,
      operation,
      error: errorSummary(mapped),
    });
    return mapped;
  }
}
