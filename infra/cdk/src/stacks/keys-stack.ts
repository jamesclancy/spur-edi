import { Duration } from 'aws-cdk-lib';
import { Key } from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';

/**
 * The environment's customer-managed KMS key (REQ-SEC-003, REQ-SEC-004). The default key
 * policy grants the account root only, so IAM policies of later stacks decide who uses the
 * key and no statement names a wildcard principal (REQ-SEC-011).
 */
export class KeysStack extends SpurStack {
  readonly key: Key;

  constructor(scope: Construct, id: string, props: SpurStackProps) {
    super(scope, id, props);
    const { config } = props;
    this.key = new Key(this, 'Key', {
      alias: `alias/spur-${config.envName}`,
      description: `spur ${config.envName}: payloads, secrets and queues`,
      enableKeyRotation: true,
      removalPolicy: removalPolicyOf(config),
      // Only used when the policy is destroy (test): the longest wait before deletion.
      pendingWindow: Duration.days(30),
    });
  }
}
