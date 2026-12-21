import { z } from 'zod';
import type { Clock } from '../clock.ts';
import { DLQ_MAX_RECEIVE_COUNT, JOB_QUEUES, type StackConfig } from '../config.ts';
import type { Probe } from '../runner.ts';
import { awsJson } from './aws-json.ts';

const listQueuesSchema = z.object({ QueueUrls: z.array(z.string()).optional() });
const attributesSchema = z.object({
  Attributes: z.object({ RedrivePolicy: z.string().optional() }).optional(),
});
const redrivePolicySchema = z.object({
  deadLetterTargetArn: z.string(),
  maxReceiveCount: z.coerce.number(),
});

/** The eight queues: each job queue and its DLQ (sections 4 and 8). */
export const EXPECTED_QUEUES: readonly string[] = JOB_QUEUES.flatMap((q) => [q, `${q}-dlq`]);

const queueName = (url: string): string => url.slice(url.lastIndexOf('/') + 1);

/**
 * ElasticMQ lists all eight queues, and every job queue redrives to its own DLQ after
 * `maxReceiveCount` 5 (AC4).
 */
export function elasticmqProbe(config: StackConfig, now: Clock): Probe {
  const endpoint = `http://${config.host}:${config.ports.elasticmq}`;
  const call = (target: string, body: unknown, signal: AbortSignal) =>
    awsJson({ endpoint, service: 'sqs', target, body, aws: config.aws, signal, now });
  return {
    name: 'elasticmq',
    async check(signal) {
      const listed = listQueuesSchema.parse(
        await call('AmazonSQS.ListQueues', { QueueNamePrefix: 'spur-local-' }, signal),
      );
      const urls = new Map((listed.QueueUrls ?? []).map((u) => [queueName(u), u]));
      const missing = EXPECTED_QUEUES.filter((q) => !urls.has(q));
      if (missing.length > 0) throw new Error(`missing queues: ${missing.join(', ')}`);
      for (const queue of JOB_QUEUES) {
        const attrs = attributesSchema.parse(
          await call(
            'AmazonSQS.GetQueueAttributes',
            { QueueUrl: urls.get(queue), AttributeNames: ['RedrivePolicy'] },
            signal,
          ),
        );
        const raw = attrs.Attributes?.RedrivePolicy;
        if (!raw) throw new Error(`${queue} has no redrive policy`);
        const policy = redrivePolicySchema.parse(JSON.parse(raw));
        if (!policy.deadLetterTargetArn.endsWith(`:${queue}-dlq`)) {
          throw new Error(`${queue} redrives to ${policy.deadLetterTargetArn}, not ${queue}-dlq`);
        }
        if (policy.maxReceiveCount !== DLQ_MAX_RECEIVE_COUNT) {
          throw new Error(
            `${queue} maxReceiveCount is ${policy.maxReceiveCount}, expected ${DLQ_MAX_RECEIVE_COUNT}`,
          );
        }
      }
    },
  };
}
