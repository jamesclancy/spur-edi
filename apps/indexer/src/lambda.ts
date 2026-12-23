// The `indexer` Lambda (section 4): DynamoDB Streams to OpenSearch. WP-602 wires the stream with
// ReportBatchItemFailures; SigV4 signing for the managed domain comes with the AWS adapters.
import { OpenSearchIndex } from '@spur/adapters-aws';
import { SystemClock } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import { createMetrics } from '@spur/engine';
import { z } from 'zod';
import { createStreamsHandler } from './streams.ts';

const env = z.object({ SPUR_OPENSEARCH_URL: z.url() }).safeParse(process.env);
if (!env.success) {
  throw new SpurError('CONFIG_INVALID', 'SPUR_OPENSEARCH_URL must be a URL', { details: {} });
}

const writeLine = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const log =
  (level: string) =>
  (message: string, data?: Record<string, unknown>): void =>
    writeLine(JSON.stringify({ level, message, ...data }));

const clock = new SystemClock();

export const handler = createStreamsHandler({
  search: new OpenSearchIndex({ node: env.data.SPUR_OPENSEARCH_URL }),
  clock,
  metrics: createMetrics(writeLine, clock),
  logger: { warn: log('warn'), error: log('error') },
});
