import { unwrapNumber } from '@spur/adapters-aws';
import { SpurError } from '@spur/domain';
import {
  errorIdentity,
  type IndexerDeps,
  indexChanges,
  isIndexable,
  type TrackingChangeRecord,
} from '@spur/search';
import type { AttributeValue } from '@spur/tracking';
import { z } from 'zod';
import type { AlertEvaluator } from './alerts.ts';
import type { WebhookEmitter } from './webhooks.ts';

// A DynamoDB Streams event as Lambda delivers it, turned into tracking change records.

/** One typed attribute value (`{ "S": "x" }`), converted to the plain value the store wrote. */
const attributeSchema: z.ZodType<AttributeValue> = z.lazy(() =>
  z.union([
    z.strictObject({ S: z.string() }).transform((v) => v.S),
    z.strictObject({ N: z.string().regex(/^-?\d/) }).transform((v) => unwrapNumber(v.N)),
    z.strictObject({ BOOL: z.boolean() }).transform((v) => v.BOOL),
    z.strictObject({ NULL: z.literal(true) }).transform(() => null),
    z.strictObject({ L: z.array(attributeSchema) }).transform((v) => v.L),
    z.strictObject({ M: itemSchema }).transform((v) => v.M),
  ]),
);
const itemSchema = z.record(z.string(), attributeSchema);

const headSchema = z.object({
  eventName: z.enum(['INSERT', 'MODIFY', 'REMOVE']),
  dynamodb: z.object({
    SequenceNumber: z.string().min(1),
    /** Epoch seconds of the change; the analytics forwarder dates removals by it (WP-609). */
    ApproximateCreationDateTime: z.number().optional(),
    Keys: z.object({ PK: z.object({ S: z.string() }), SK: z.object({ S: z.string() }) }),
    NewImage: z.unknown().optional(),
    OldImage: z.unknown().optional(),
  }),
});
export const eventSchema = z.object({ Records: z.array(headSchema) });

type StreamChange = TrackingChangeRecord & { sequenceNumber: string };

export interface StreamsBatchResponse {
  batchItemFailures: { itemIdentifier: string }[];
}

export function problems(error: z.ZodError): string[] {
  return error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
}

export function parseImage(image: unknown): TrackingChangeRecord['newImage'] {
  if (image === undefined) return undefined;
  const parsed = itemSchema.safeParse(image);
  if (parsed.success) return parsed.data;
  throw new SpurError('FIELD_INVALID', 'Streams image has an unsupported attribute', {
    details: { problems: problems(parsed.error) },
  });
}

/**
 * The indexer Lambda's handler. It returns the records that failed, so Lambda delivers again from
 * the first of them (`ReportBatchItemFailures`); repeating the ones that worked is harmless
 * because of the external versions. An event without readable keys or sequence numbers throws,
 * which fails the whole batch. With `alerts`, the tenant alert rules are evaluated on the same
 * changes once they are indexed (CR-042). With `webhooks`, their events are sent as `webhook` jobs
 * after indexing as well (CR-092); the changes whose jobs could not be sent are reported as
 * failed, so the retry repeats the send while the index write it repeats changes nothing.
 */
export function createStreamsHandler(
  deps: IndexerDeps & { alerts?: AlertEvaluator; webhooks?: WebhookEmitter },
): (event: unknown) => Promise<StreamsBatchResponse> {
  return async (event) => {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) {
      throw new SpurError('FIELD_INVALID', 'Not a DynamoDB Streams event', {
        details: { problems: problems(parsed.error) },
      });
    }
    const failed: string[] = [];
    const changes: StreamChange[] = [];
    for (const { eventName, dynamodb } of parsed.data.Records) {
      const keys = { PK: dynamodb.Keys.PK.S, SK: dynamodb.Keys.SK.S };
      // Most records are links, events and counters: skip them before converting their images.
      if (!isIndexable({ eventName, keys })) continue;
      const sequenceNumber = dynamodb.SequenceNumber;
      try {
        const newImage = parseImage(dynamodb.NewImage);
        const oldImage = parseImage(dynamodb.OldImage);
        changes.push({
          eventName,
          keys,
          sequenceNumber,
          ...(newImage === undefined ? {} : { newImage }),
          ...(oldImage === undefined ? {} : { oldImage }),
        });
      } catch (error) {
        failed.push(sequenceNumber);
        deps.logger.warn('stream record is not readable', {
          sequenceNumber,
          ...errorIdentity(error),
        });
      }
    }
    const { failures } = await indexChanges(changes, deps);
    // CR-042: alerts after the index write; the evaluator never rejects, so a failed
    // notification never fails the batch. CR-092: webhooks beside them; neither rejects.
    const [, unsent = []] = await Promise.all([deps.alerts?.(changes), deps.webhooks?.(changes)]);
    failed.push(...failures.map((f) => f.record.sequenceNumber));
    failed.push(...unsent.map((r) => r.sequenceNumber));
    const unique = [...new Set(failed)];
    return { batchItemFailures: unique.map((itemIdentifier) => ({ itemIdentifier })) };
  };
}
