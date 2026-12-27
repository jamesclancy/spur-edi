import { CreateBucketCommand, HeadBucketCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { awsErrorInfo } from './aws-errors.ts';
import { configuredQueues, type QueueUrls } from './sqs-queue.ts';

// Local and test use only, like bootstrapTrackingTable: in AWS these come from CDK (WP-601).

/** Section 4 AWS topology: every job queue has a DLQ with `maxReceiveCount` 5. */
const MAX_RECEIVES = 5;

/** Creates the bucket if it is missing. Returns true when it created it. */
export async function bootstrapBucket(client: S3Client, bucket: string): Promise<boolean> {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return false;
  } catch (error) {
    if (awsErrorInfo(error).status !== 404) throw error;
  }
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    return true;
  } catch (error) {
    // Another process created it first.
    if (awsErrorInfo(error).status === 409) return false;
    throw error;
  }
}

/** The queue name: the last path segment of its URL. */
export function queueNameOf(queueUrl: string): string {
  return new URL(queueUrl).pathname.split('/').at(-1) ?? '';
}

async function queueExists(client: SQSClient, name: string): Promise<boolean> {
  try {
    await client.send(new GetQueueUrlCommand({ QueueName: name }));
    return true;
  } catch (error) {
    const { name: errorName } = awsErrorInfo(error);
    if (/QueueDoesNotExist|NonExistentQueue/.test(errorName)) return false;
    throw error;
  }
}

/**
 * Creates each missing job queue with its `<name>-dlq` and redrive policy; existing queues are
 * left alone. Returns the names of the job queues it created. `maxReceiveCount` is for tests that
 * kill workers on purpose (the chaos suite, SPEC-Q-874); everything else keeps the default 5.
 */
export async function bootstrapQueues(
  client: SQSClient,
  queueUrls: QueueUrls,
  options: { visibilityTimeoutSeconds?: number; maxReceiveCount?: number } = {},
): Promise<string[]> {
  const created: string[] = [];
  for (const queue of configuredQueues(queueUrls)) {
    const name = queueNameOf(queueUrls[queue] ?? '');
    if (await queueExists(client, name)) continue;
    const dlq = await client.send(new CreateQueueCommand({ QueueName: `${name}-dlq` }));
    const attributes = await client.send(
      new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'] }),
    );
    await client.send(
      new CreateQueueCommand({
        QueueName: name,
        Attributes: {
          VisibilityTimeout: String(options.visibilityTimeoutSeconds ?? 30),
          RedrivePolicy: JSON.stringify({
            deadLetterTargetArn: attributes.Attributes?.QueueArn,
            maxReceiveCount: options.maxReceiveCount ?? MAX_RECEIVES,
          }),
        },
      }),
    );
    created.push(name);
  }
  return created;
}
