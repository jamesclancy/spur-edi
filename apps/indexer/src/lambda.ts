// The `indexer` Lambda (section 4): DynamoDB Streams to OpenSearch. WP-602 wires the stream with
// ReportBatchItemFailures. Under SPUR_RUNTIME=aws requests are SigV4-signed (WP-604b).
import { SystemClock } from '@spur/adapters-local';
import { createMetrics } from '@spur/engine';
import { awsAlertEvaluator } from './aws-alerts.ts';
import { awsWebhookEmitter } from './aws-webhooks.ts';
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
const metrics = createMetrics(writeLine, clock);
const logger = { warn: log('warn'), error: log('error') };

const webhooks =
  process.env.SPUR_RUNTIME === 'aws'
    ? awsWebhookEmitter(process.env, { clock, metrics, logger })
    : undefined;

export const handler = createStreamsHandler({
  search: indexerSearch(process.env),
  clock,
  metrics,
  logger,
  // CR-042: tenant alert rules, under SPUR_RUNTIME=aws (the only runtime of this function).
  ...(process.env.SPUR_RUNTIME === 'aws'
    ? { alerts: awsAlertEvaluator(process.env, { clock, metrics, logger }) }
    : {}),
  // CR-092: event webhooks, once the `webhook` queue is deployed (WP-813).
  ...(webhooks === undefined ? {} : { webhooks }),
});
