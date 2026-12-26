// The `indexer` Lambda (section 4): DynamoDB Streams to OpenSearch. WP-602 wires the stream with
// ReportBatchItemFailures. Under SPUR_RUNTIME=aws requests are SigV4-signed (WP-604b).
import { SystemClock } from '@spur/adapters-local';
import { createMetrics } from '@spur/engine';
import { indexerSearch } from './search.ts';
import { createStreamsHandler } from './streams.ts';

const writeLine = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const log =
  (level: string) =>
  (message: string, data?: Record<string, unknown>): void =>
    writeLine(JSON.stringify({ level, message, ...data }));

const clock = new SystemClock();

export const handler = createStreamsHandler({
  search: indexerSearch(process.env),
  clock,
  metrics: createMetrics(writeLine, clock),
  logger: { warn: log('warn'), error: log('error') },
});
