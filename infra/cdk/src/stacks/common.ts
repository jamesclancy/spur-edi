import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import type { EnvironmentConfig } from '../config/index.ts';

export interface SpurStackProps extends StackProps {
  readonly config: EnvironmentConfig;
}

/** A stack of one environment: its AZs come from the config, never from a lookup (Q-690). */
export class SpurStack extends Stack {
  readonly config: EnvironmentConfig;

  constructor(scope: Construct, id: string, props: SpurStackProps) {
    super(scope, id, props);
    this.config = props.config;
  }

  override get availabilityZones(): string[] {
    return [...this.config.availabilityZones];
  }
}

/** The removal policy for stateful resources: retained in staging and prod (NFR-12). */
export function removalPolicyOf(config: EnvironmentConfig): RemovalPolicy {
  return config.removalPolicy === 'retain' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
}

/** The environment's alarm topic (WP-605); the key policy names it before the topic exists. */
export const alarmTopicName = (env: string): string => `spur-${env}-alarms`;

/** The DLQ of the inbound EventBridge rules' targets (WP-605); named in the key policy too. */
export const inboundEventsDlqName = (env: string): string => `spur-${env}-inbound-events-dlq`;

/** The analytics bucket (WP-609), which also holds the CUR export; named in the key policy too. */
export const analyticsBucketName = (env: string): string => `spur-${env}-analytics`;

/**
 * The service that writes a CUR 2.0 data export into a bucket, as AWS's Data Exports bucket policy
 * names it (WP-608c, Q-869).
 */
export const DATA_EXPORT_SERVICES = ['bcm-data-exports.amazonaws.com'] as const;
