import { randomUUID } from 'node:crypto';
import { createAwsAdapters } from '@spur/adapters-aws';
import { createAdapters, TestClock } from '@spur/adapters-local';
import { createWebhookClient } from '@spur/channels';
import type { WebhookJob } from '@spur/domain';
import type { CompiledWebhook } from '@spur/ports';
import { makeWebhookJob } from '@spur/ports/contract';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { createWebhookHandler } from '../../src/webhook.ts';
import { recordingLog } from '../support.ts';
import { WebhookReceiver } from '../webhook-receiver.ts';
import { verifyWebhook } from '../webhook-verifier.ts';

// WP-813 AC13: the Secrets Manager SecretStore against moto (Q-697) holds a `webhook/` ref; the
// handler reads the URL and secret from it and delivers to the HTTP twin. The other ports are the
// memory ones: only the secret path is under test here.

const ACCOUNT = '123456789012';
const QUEUE = `https://sqs.eu-west-1.amazonaws.com/${ACCOUNT}/spur-test`;
const run = `spur/test-${randomUUID()}`;
// Placeholders for a throwaway emulator and a deployment that is never reached, not secrets.
const env: Record<string, string> = {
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
  SPUR_SECRETS_PREFIX: `${run}/channels/`,
  SPUR_ALERT_SECRETS_PREFIX: `${run}/alerts/`,
  SPUR_WEBHOOK_SECRETS_PREFIX: `${run}/webhooks/`,
  SPUR_SECRETS_KMS_KEY_ID: 'alias/spur-test',
  SPUR_SCHEDULE_GROUP: 'spur-test-polls',
  SPUR_SCHEDULER_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/spur-test-scheduler`,
  SPUR_SES_SENDER: 'no-reply@spur.example',
  SPUR_OIDC_ISSUER: 'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_test',
  SPUR_OIDC_AUDIENCE: 'spur-api-client',
};

describe('WP-813 AC13 delivery with a webhook ref in Secrets Manager (moto)', () => {
  const aws = createAwsAdapters(env, {
    harness: {
      secretsmanager: {
        endpoint: inject('motoEndpoint'),
        credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' },
      },
    },
  });
  afterAll(() => aws.close());

  it('WP-813 AC13 REQ-SEC-017 the URL and secret come from the ref and the signature verifies end to end', async () => {
    const receiver = await new WebhookReceiver().start();
    const client = createWebhookClient({ enforce: false, allowedNetworks: [] });
    try {
      const job = makeWebhookJob(1);
      const ref = `webhook/${job.tenantId}/${randomUUID()}`;
      const secret = 'moto-signing-secret-0123456789abcdefghijklmnop';
      await aws.secrets.put(ref, { url: `${receiver.url}/erp`, secret });
      const clock = new TestClock(job.firstAttemptAt);
      const memory = createAdapters('memory', {}, { clock });
      const webhook: CompiledWebhook = {
        id: job.subscriptionId,
        name: 'ERP',
        events: ['sent'],
        includeTest: false,
        secretRef: ref,
      };
      await memory.configSnapshots.publish(job.tenantId, {
        tenantId: job.tenantId,
        version: 1,
        checksum: '',
        builtAt: job.firstAttemptAt,
        alertRules: [],
        webhooks: [webhook],
        routes: [],
        translationRules: [],
        grammars: [],
        mappingBundles: [],
        codeLists: [],
        envelopeProfiles: [],
        partners: [],
        partnerGroups: [],
        channels: [],
      });
      const sent: WebhookJob[] = [];
      const handler = createWebhookHandler({
        snapshots: memory.configSnapshots,
        secrets: aws.secrets,
        tracking: memory.tracking,
        queue: { send: async (_q, jobs) => void sent.push(...(jobs as WebhookJob[])) },
        clock,
        client,
        log: recordingLog().log,
      });
      expect(await handler([{ messageId: 'm1', receiveCount: 1, job }])).toEqual([]);
      expect(sent).toEqual([]);
      const request = receiver.seen[0];
      if (request === undefined) throw new Error('nothing delivered');
      expect(request.path).toBe('/erp');
      const nowSeconds = Math.floor(clock.now().getTime() / 1000);
      expect(verifyWebhook({ ...request, secret, nowSeconds })).toBe(true);
    } finally {
      await client.close();
      await receiver.close();
    }
  });
});
