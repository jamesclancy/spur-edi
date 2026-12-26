// The `analytics` Lambda (WP-609, Q-696): the tracking table's stream to Data Firehose, which
// writes the Iceberg tables `artifacts` and `artifact_events` (section 7 Analytics).
import { createFirehoseWriter, type FirehoseRecordFailure } from '@spur/adapters-aws';
import { SpurError } from '@spur/domain';
import { errorIdentity } from '@spur/search';
import { z } from 'zod';
import { type AnalyticsChange, isAnalyticsChange, toAnalyticsRow } from './analytics.ts';
import { eventSchema, parseImage, problems, type StreamsBatchResponse } from './streams.ts';

export interface AnalyticsDeps {
  writer: { putRecords(records: Uint8Array[]): Promise<{ failed: FirehoseRecordFailure[] }> };
  logger: {
    warn(message: string, data?: Record<string, unknown>): void;
    error(message: string, data?: Record<string, unknown>): void;
  };
}

const encoder = new TextEncoder();

/**
 * The forwarder's handler. Rows go to the writer, which calls Firehose within its limits and
 * retries failed records; the stream records whose rows still fail, or whose image does not
 * decode, are returned as batch item failures (`ReportBatchItemFailures`). Lambda then delivers
 * again from the first of them, so a later record's row can be written twice: the tables are
 * append-only histories and reports pick each artifact's highest `version` (SPEC-Q-850).
 * Logs carry sequence numbers, counts and error codes only (REQ-CON-008).
 */
export function createAnalyticsHandler(
  deps: AnalyticsDeps,
): (event: unknown) => Promise<StreamsBatchResponse> {
  return async (event) => {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) {
      throw new SpurError('FIELD_INVALID', 'Not a DynamoDB Streams event', {
        details: { problems: problems(parsed.error) },
      });
    }
    const failed: string[] = [];
    const sequences: string[] = [];
    const records: Uint8Array[] = [];
    for (const { eventName, dynamodb } of parsed.data.Records) {
      const keys = { PK: dynamodb.Keys.PK.S, SK: dynamodb.Keys.SK.S };
      if (!isAnalyticsChange({ eventName, keys })) continue;
      const sequenceNumber = dynamodb.SequenceNumber;
      try {
        const newImage = parseImage(dynamodb.NewImage);
        const oldImage = parseImage(dynamodb.OldImage);
        const change: AnalyticsChange = {
          eventName,
          keys,
          ...(newImage === undefined ? {} : { newImage }),
          ...(oldImage === undefined ? {} : { oldImage }),
          ...(dynamodb.ApproximateCreationDateTime === undefined
            ? {}
            : { approximateCreationDateTime: dynamodb.ApproximateCreationDateTime }),
        };
        const row = toAnalyticsRow(change);
        if (row === undefined) continue;
        records.push(encoder.encode(`${JSON.stringify(row)}\n`));
        sequences.push(sequenceNumber);
      } catch (error) {
        failed.push(sequenceNumber);
        deps.logger.warn('stream record is not readable', {
          sequenceNumber,
          ...errorIdentity(error),
        });
      }
    }
    if (records.length > 0) {
      try {
        const result = await deps.writer.putRecords(records);
        for (const f of result.failed) failed.push(sequences[f.index] as string);
        if (result.failed.length > 0) {
          deps.logger.error('analytics rows not delivered', {
            count: result.failed.length,
            errorCodes: [...new Set(result.failed.map((f) => f.errorCode))],
          });
        }
      } catch (error) {
        failed.push(...sequences);
        deps.logger.error('analytics delivery refused', {
          count: sequences.length,
          ...errorIdentity(error),
        });
      }
    }
    return { batchItemFailures: failed.map((itemIdentifier) => ({ itemIdentifier })) };
  };
}

const envSchema = z.object({
  SPUR_AWS_REGION: z.string().min(1),
  SPUR_FIREHOSE_STREAM: z.string().min(1),
});

const writeLine = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const log =
  (level: string) =>
  (message: string, data?: Record<string, unknown>): void =>
    writeLine(JSON.stringify({ level, message, ...data }));

let live: ((event: unknown) => Promise<StreamsBatchResponse>) | undefined;

/** The Lambda entry: the environment is read on the first invocation; problems name variables. */
export const handler = (event: unknown): Promise<StreamsBatchResponse> => {
  if (live === undefined) {
    const env = envSchema.safeParse(process.env);
    if (!env.success) {
      throw new SpurError('CONFIG_INVALID', 'Invalid analytics environment', {
        details: { problems: env.error.issues.map((i) => i.path.join('.')) },
      });
    }
    live = createAnalyticsHandler({
      writer: createFirehoseWriter(env.data.SPUR_AWS_REGION, env.data.SPUR_FIREHOSE_STREAM),
      logger: { warn: log('warn'), error: log('error') },
    });
  }
  return live(event);
};
