import { Aws, Duration } from 'aws-cdk-lib';
import { Effect, PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Key } from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';
import {
  alarmTopicName,
  inboundEventsDlqName,
  removalPolicyOf,
  SpurStack,
  type SpurStackProps,
} from './common.ts';

/**
 * The environment's customer-managed KMS key (REQ-SEC-003, REQ-SEC-004). The default key
 * policy grants the account root, so IAM policies of later stacks decide who uses the key and no
 * statement names a wildcard principal (REQ-SEC-011). Two AWS services that publish without a
 * role of ours get a statement each, bound by encryption context to one resource (WP-605):
 * CloudWatch to the alarm topic, EventBridge to the inbound rules' DLQ.
 */
export class KeysStack extends SpurStack {
  readonly key: Key;

  constructor(scope: Construct, id: string, props: SpurStackProps) {
    super(scope, id, props);
    const { config } = props;
    const env = config.envName;
    this.key = new Key(this, 'Key', {
      alias: `alias/spur-${env}`,
      description: `spur ${env}: payloads, secrets and queues`,
      enableKeyRotation: true,
      removalPolicy: removalPolicyOf(config),
      // Only used when the policy is destroy (test): the longest wait before deletion.
      pendingWindow: Duration.days(30),
    });
    const arn = (service: string, name: string) =>
      `arn:${Aws.PARTITION}:${service}:${this.region}:${this.account}:${name}`;
    // SNS and SQS put the topic or queue ARN in the encryption context of every data key; a
    // service principal acting for itself has no kms:ViaService value (SPEC-Q-812).
    const publisher = (service: string, contextKey: string, resourceArn: string) =>
      new PolicyStatement({
        effect: Effect.ALLOW,
        principals: [new ServicePrincipal(service)],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
        resources: ['*'],
        conditions: { StringEquals: { [`kms:EncryptionContext:${contextKey}`]: resourceArn } },
      });
    this.key.addToResourcePolicy(
      publisher('cloudwatch.amazonaws.com', 'aws:sns:topicArn', arn('sns', alarmTopicName(env))),
    );
    this.key.addToResourcePolicy(
      publisher('events.amazonaws.com', 'aws:sqs:arn', arn('sqs', inboundEventsDlqName(env))),
    );
  }
}
