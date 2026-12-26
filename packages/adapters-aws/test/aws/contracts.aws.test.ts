import { randomUUID } from 'node:crypto';
import { DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  type BucketLocationConstraint,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  CreateScheduleGroupCommand,
  DeleteScheduleGroupCommand,
  SchedulerClient,
} from '@aws-sdk/client-scheduler';
import {
  DeleteSecretCommand,
  ListSecretsCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import {
  DeleteQueueCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { type Logger, TestClock } from '@spur/adapters-local';
import type { QueueName } from '@spur/ports';
import {
  describeBlobStore,
  describeJobQueue,
  describeMailer,
  describeScheduleStore,
  describeSearchIndex,
  describeSecretStore,
  describeTrackingStore,
  sleep,
} from '@spur/ports/contract';
import { afterAll, beforeAll, describe } from 'vitest';
import { z } from 'zod';
import {
  bootstrapQueues,
  bootstrapTrackingTable,
  createDynamoTrackingStore,
  EventBridgeScheduleStore,
  OpenSearchIndex,
  openSearchTransport,
  QUEUE_NAMES,
  type QueueUrls,
  queueNameOf,
  SecretsManagerSecretStore,
  SesMailer,
  SqsJobConsumer,
  SqsJobQueue,
} from '../../src/index.ts';
import { s3BlobStoreHarness } from '../s3-contract-harness.ts';
import { listSchedules } from '../schedule-harness.ts';

// Q-690, WP-604 AC10: every AWS adapter's port contract suite against real AWS in the test
// account, run by a human (`pnpm --filter @spur/adapters-aws test:aws`). Credentials come from the
// default provider chain. Buckets, queues, the table and the schedule group are created for the
// run and deleted after it; the OpenSearch domain, KMS key, scheduler role, ingest queue and SES
// sender are the account's own, named by SPUR_AWS_TEST_* variables. A suite whose variables are
// missing is skipped.

const optional = z.string().min(1).optional();
const env = z
  .object({
    SPUR_AWS_TEST_ACCOUNT: z.string().regex(/^\d{12}$/),
    SPUR_AWS_TEST_REGION: z.string().min(1),
    SPUR_AWS_TEST_NAME_PREFIX: z
      .string()
      .regex(/^[a-z0-9-]{1,20}$/)
      .default('spur-awstest'),
    SPUR_AWS_TEST_OPENSEARCH_URL: z.url().optional(),
    SPUR_AWS_TEST_SECRET_PREFIX: optional,
    SPUR_AWS_TEST_KMS_KEY_ID: optional,
    SPUR_AWS_TEST_SCHEDULER_ROLE_ARN: optional,
    SPUR_AWS_TEST_INGEST_QUEUE_ARN: optional,
    SPUR_AWS_TEST_SES_SENDER: optional,
  })
  .parse(process.env);

const region = env.SPUR_AWS_TEST_REGION;
const run = `${env.SPUR_AWS_TEST_NAME_PREFIX}-${randomUUID().slice(0, 8)}`;
const unique = () => `${run}-${randomUUID().slice(0, 8)}`;

const s3 = new S3Client({ region });
const sqs = new SQSClient({ region });
const secrets = new SecretsManagerClient({ region });
const scheduler = new SchedulerClient({ region });
const ses = new SESv2Client({ region });
const cleanups: (() => Promise<unknown>)[] = [];

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
  for (const client of [s3, sqs, secrets, scheduler, ses]) client.destroy();
});

const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };

async function emptyAndDeleteBucket(bucket: string): Promise<void> {
  for (;;) {
    const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket }));
    const keys = (listed.Contents ?? []).map((o) => ({ Key: o.Key }));
    if (keys.length === 0) break;
    await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys } }));
  }
  await s3.send(new DeleteBucketCommand({ Bucket: bucket }));
}

describeBlobStore('S3BlobStore against AWS', async () => {
  const bucket = unique();
  await s3.send(
    new CreateBucketCommand({
      Bucket: bucket,
      ...(region === 'us-east-1'
        ? {}
        : {
            CreateBucketConfiguration: { LocationConstraint: region as BucketLocationConstraint },
          }),
    }),
  );
  cleanups.push(() => emptyAndDeleteBucket(bucket));
  return s3BlobStoreHarness(s3, bucket);
});

describeJobQueue('SQS adapters against AWS', async () => {
  const prefix = unique();
  const queueUrls = Object.fromEntries(
    QUEUE_NAMES.map((q) => [
      q,
      `https://sqs.${region}.amazonaws.com/${env.SPUR_AWS_TEST_ACCOUNT}/${prefix}-${q}`,
    ]),
  ) as unknown as QueueUrls;
  // The suite steps one second past the visibility timeout between redeliveries.
  await bootstrapQueues(sqs, queueUrls, { visibilityTimeoutSeconds: 3 });
  for (const q of QUEUE_NAMES) {
    for (const name of [
      queueNameOf(queueUrls[q] ?? ''),
      `${queueNameOf(queueUrls[q] ?? '')}-dlq`,
    ]) {
      cleanups.push(async () => {
        const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: name }));
        await sqs.send(new DeleteQueueCommand({ QueueUrl }));
      });
    }
  }
  const dead = new Map<string, string>();
  return {
    queue: new SqsJobQueue({ client: sqs, queueUrls }),
    consumer: new SqsJobConsumer({ client: sqs, queueUrls, waitTimeSeconds: 5 }),
    visibilityTimeoutSeconds: 2,
    advanceSeconds: (seconds) => sleep(seconds * 1000),
    deadLetters: async (name: QueueName) => {
      const dlq = await sqs.send(
        new GetQueueUrlCommand({ QueueName: `${queueNameOf(queueUrls[name] ?? '')}-dlq` }),
      );
      const out = await sqs.send(
        new ReceiveMessageCommand({ QueueUrl: dlq.QueueUrl, MaxNumberOfMessages: 10 }),
      );
      for (const m of out.Messages ?? []) dead.set(m.MessageId ?? '', m.Body ?? '');
      return [...dead.values()];
    },
    sendRaw: async (name, body) => {
      await sqs.send(new SendMessageCommand({ QueueUrl: queueUrls[name], MessageBody: body }));
    },
  };
});

describe('DynamoDB tracking store against AWS', () => {
  const tableName = unique();
  const dynamo = new DynamoDBClient({ region });
  beforeAll(async () => {
    await bootstrapTrackingTable(dynamo, tableName);
  });
  afterAll(async () => {
    await dynamo.send(new DeleteTableCommand({ TableName: tableName })).catch(() => undefined);
    dynamo.destroy();
  });
  describeTrackingStore('DynamoDB adapter against AWS', async () => {
    const clock = new TestClock(new Date());
    return {
      store: createDynamoTrackingStore({ tableName, clientConfig: { region }, clock }),
      now: () => clock.now(),
      advanceSeconds: async (s) => clock.advanceSeconds(s),
    };
  });
});

const opensearchUrl = env.SPUR_AWS_TEST_OPENSEARCH_URL;
describe.skipIf(opensearchUrl === undefined)('OpenSearch index against AWS', () => {
  describeSearchIndex('OpenSearchIndex with SigV4 against AWS', async () => ({
    index: new OpenSearchIndex({
      transport: openSearchTransport(opensearchUrl ?? '', { sigv4: { region } }),
      refresh: true,
    }),
  }));
});

const secretPrefix = env.SPUR_AWS_TEST_SECRET_PREFIX;
const kmsKeyId = env.SPUR_AWS_TEST_KMS_KEY_ID;
describe.skipIf(secretPrefix === undefined || kmsKeyId === undefined)(
  'Secrets Manager against AWS',
  () => {
    const prefix = `${secretPrefix ?? ''}${run}/`;
    afterAll(async () => {
      const listed = await secrets.send(
        new ListSecretsCommand({ Filters: [{ Key: 'name', Values: [prefix] }] }),
      );
      for (const { ARN } of listed.SecretList ?? []) {
        await secrets.send(
          new DeleteSecretCommand({ SecretId: ARN, ForceDeleteWithoutRecovery: true }),
        );
      }
    });
    describeSecretStore('SecretsManagerSecretStore against AWS', async () => {
      const lines: string[] = [];
      const log = (message: string, data?: Record<string, unknown>) =>
        lines.push(JSON.stringify({ message, ...data }));
      const store = new SecretsManagerSecretStore({
        client: secrets,
        prefix: `${prefix}${randomUUID().slice(0, 8)}/`,
        kmsKeyId: kmsKeyId ?? '',
        logger: { info: log, warn: log, error: log },
      });
      return { store, logLines: () => lines };
    });
  },
);

const roleArn = env.SPUR_AWS_TEST_SCHEDULER_ROLE_ARN;
const ingestQueueArn = env.SPUR_AWS_TEST_INGEST_QUEUE_ARN;
describe.skipIf(roleArn === undefined || ingestQueueArn === undefined)(
  'EventBridge Scheduler against AWS',
  () => {
    describeScheduleStore('EventBridgeScheduleStore against AWS', async () => {
      const groupName = unique();
      await scheduler.send(new CreateScheduleGroupCommand({ Name: groupName }));
      cleanups.push(() => scheduler.send(new DeleteScheduleGroupCommand({ Name: groupName })));
      const store = new EventBridgeScheduleStore({
        client: scheduler,
        groupName,
        ingestQueueArn: ingestQueueArn ?? '',
        roleArn: roleArn ?? '',
        logger: silent,
      });
      return { store, list: () => listSchedules(scheduler, groupName) };
    });
  },
);

// The suite sends to ops@example.com: the account's SES must be out of the sandbox.
const sender = env.SPUR_AWS_TEST_SES_SENDER;
describe.skipIf(sender === undefined)('SES against AWS', () => {
  describeMailer('SesMailer against AWS', async () => ({
    mailer: new SesMailer({ client: ses, sender: sender ?? '', logger: silent }),
  }));
});
