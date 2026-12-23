import { SpurError } from '@spur/domain';
import { correlationOf, errorFields, type LogSink, withCorrelation } from '@spur/engine';
import type { Job, JobHandler, QueueName, ReceivedJob } from '@spur/ports';
import { z } from 'zod';

/** Without a message id a record cannot be reported as failed, so the event itself is invalid. */
const eventSchema = z.object({
  Records: z.array(z.looseObject({ messageId: z.string().min(1) })),
});

const recordSchema = z.object({
  body: z.string().transform((text, ctx): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'not JSON' });
      return z.NEVER;
    }
  }),
  attributes: z.object({
    ApproximateReceiveCount: z
      .string()
      .regex(/^[1-9]\d{0,8}$/)
      .transform(Number),
  }),
});

/** The partial batch response of an SQS event source (REQ-ENG-009). */
export interface SqsBatchResponse {
  batchItemFailures: { itemIdentifier: string }[];
}

/**
 * A Lambda handler around one queue's job handler (REQ-ARC-005). Malformed records are reported
 * as failed, so they end in the DLQ; the rest of the batch still runs. An event that is not an
 * SQS event throws, which makes SQS deliver the whole batch again.
 */
export function sqsHandler(
  queue: QueueName,
  handler: JobHandler,
  sink: LogSink,
): (event: unknown) => Promise<SqsBatchResponse> {
  const log = withCorrelation(sink, correlationOf(undefined));
  return async (event) => {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) {
      log.error('sqs.invalid_event', { queue, issues: issuesOf(parsed.error) });
      throw new SpurError('INTERNAL', 'Not an SQS event', { details: { queue } });
    }
    const failed: string[] = [];
    const batch: ReceivedJob[] = [];
    for (const { messageId, ...rest } of parsed.data.Records) {
      const record = recordSchema.safeParse(rest);
      if (!record.success) {
        log.error('sqs.malformed_record', { queue, messageId, issues: issuesOf(record.error) });
        failed.push(messageId);
        continue;
      }
      batch.push({
        messageId,
        receiveCount: record.data.attributes.ApproximateReceiveCount,
        // The engine handler validates the job itself (REQ-ENG-002).
        job: record.data.body as Job,
      });
    }
    if (batch.length > 0) {
      try {
        failed.push(...(await handler(batch)));
      } catch (error) {
        // A rejection fails the whole batch (JobHandler). Rethrowing would let the Lambda runtime
        // log the error's message, which can carry payload text.
        log.error('sqs.handler_failed', { queue, ...errorFields(error) });
        failed.push(...batch.map((received) => received.messageId));
      }
    }
    return { batchItemFailures: failed.map((itemIdentifier) => ({ itemIdentifier })) };
  };
}

/** Codes and paths only: a message can quote the value it refused (REQ-CON-008). */
function issuesOf(error: z.ZodError): { code: string | undefined; path: string }[] {
  return error.issues.map((issue) => ({ code: issue.code, path: issue.path.join('.') }));
}
