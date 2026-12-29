import { silentLogger, TestClock } from '@spur/adapters-local';
import { describe, expect, it } from 'vitest';
import { awsWebhookEmitter } from '../src/aws-webhooks.ts';
import { artifactItem, TENANT_A } from './support.ts';

const ACCOUNT = '123456789012';
const QUEUE = `https://sqs.eu-west-1.amazonaws.com/${ACCOUNT}/spur-test`;
const AWS_ENV: Record<string, string> = {
  SPUR_RUNTIME: 'aws',
  SPUR_AWS_REGION: 'eu-west-1',
  SPUR_S3_BUCKET: 'spur-test-payloads',
  SPUR_SQS_INGEST_URL: `${QUEUE}-ingest`,
  SPUR_SQS_PROCESS_URL: `${QUEUE}-process`,
  SPUR_SQS_FLUSH_URL: `${QUEUE}-flush`,
  SPUR_SQS_DELIVER_URL: `${QUEUE}-deliver`,
  SPUR_SQS_INGEST_ARN: `arn:aws:sqs:eu-west-1:${ACCOUNT}:spur-test-ingest`,
  SPUR_DYNAMODB_TABLE: 'spur-test-tracking',
  SPUR_OPENSEARCH_URL: 'https://search-spur-test.eu-west-1.es.amazonaws.com',
  SPUR_SECRETS_PREFIX: 'spur/test/channels/',
  SPUR_ALERT_SECRETS_PREFIX: 'spur/test/alerts/',
  SPUR_SECRETS_KMS_KEY_ID: 'alias/spur-test',
  SPUR_SCHEDULE_GROUP: 'spur-test-polls',
  SPUR_SCHEDULER_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/spur-test-scheduler`,
  SPUR_SES_SENDER: 'no-reply@spur.example',
  SPUR_OIDC_ISSUER: 'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_test',
  SPUR_OIDC_AUDIENCE: 'spur-api-client',
};
const options = {
  clock: new TestClock('2026-11-20T00:00:00Z'),
  metrics: { emit() {} },
  logger: silentLogger,
};

describe('WP-812 the aws indexer webhook wiring (CR-092)', () => {
  it('REQ-API-016 WP-812 no webhook step until SPUR_SQS_WEBHOOK_URL names the queue', () => {
    expect(awsWebhookEmitter(AWS_ENV, options)).toBeUndefined();
  });

  it('REQ-API-016 WP-812 builds from the aws adapter environment; changes without events send nothing', async () => {
    const emit = awsWebhookEmitter(
      { ...AWS_ENV, SPUR_SQS_WEBHOOK_URL: `${QUEUE}-webhook` },
      options,
    );
    expect(emit).toBeDefined();
    const newImage = artifactItem(TENANT_A);
    const keys = { PK: String(newImage.PK), SK: String(newImage.SK) };
    await expect(emit?.([{ eventName: 'MODIFY', keys, newImage }])).resolves.toEqual([]);
  });
});
