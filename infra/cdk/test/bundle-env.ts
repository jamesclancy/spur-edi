/** A complete `aws` environment with placeholder values; nothing is called at load. */
export const AWS_ENV: Record<string, string> = {
  SPUR_RUNTIME: 'aws',
  SPUR_AWS_REGION: 'us-east-1',
  SPUR_S3_BUCKET: 'spur-test-payloads',
  SPUR_SQS_INGEST_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-ingest',
  SPUR_SQS_PROCESS_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-process',
  SPUR_SQS_FLUSH_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-flush',
  SPUR_SQS_DELIVER_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-deliver',
  SPUR_SQS_INGEST_ARN: 'arn:aws:sqs:us-east-1:111111111111:spur-test-ingest',
  SPUR_DYNAMODB_TABLE: 'spur-test-tracking',
  SPUR_OPENSEARCH_URL: 'https://search.spur.invalid',
  SPUR_SECRETS_PREFIX: 'spur/test/channels/',
  SPUR_SECRETS_KMS_KEY_ID: 'arn:aws:kms:us-east-1:111111111111:key/stand-in',
  SPUR_SCHEDULE_GROUP: 'spur-test-polls',
  SPUR_SCHEDULER_ROLE_ARN: 'arn:aws:iam::111111111111:role/spur-test-poll-scheduler',
  SPUR_SES_SENDER: 'noreply@test.spur.invalid',
  SPUR_OIDC_ISSUER: 'https://auth.test.spur.invalid',
  SPUR_OIDC_AUDIENCE: 'spur-test',
};

/** The child's environment: `PATH`, no instance metadata, the placeholders; no `NODE_PATH`. */
export const PROBE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? '',
  AWS_EC2_METADATA_DISABLED: 'true',
  ...AWS_ENV,
};
