import { Duration } from 'aws-cdk-lib';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
  type CfnBucket,
  HttpMethods,
  type LifecycleRule,
  ObjectOwnership,
} from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { type EnvironmentConfig, STAGING_RETENTION_DAYS } from '../config/index.ts';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';

/**
 * The object tag the S3 blob store sets at `put` (WP-604, Q-703): `payload` for `in/`, `proc/`,
 * `out/` and `inbox/`, `archive` for `archive/`, `staging` for `uploads/`, none for `config/`,
 * `bundles/` and `tests/`, which never expire.
 */
export const RETENTION_TAG_KEY = 'spur-retention';

export interface StorageStackProps extends SpurStackProps {
  readonly key: IKey;
}

/** REQ-BLOB-003, Q-073, Q-703: lifecycle rules by retention tag, never by key prefix. */
export function lifecycleRules(config: EnvironmentConfig): LifecycleRule[] {
  const byTag = (value: string, days: number): LifecycleRule => ({
    id: `expire-${value}`,
    tagFilters: { [RETENTION_TAG_KEY]: value },
    expiration: Duration.days(days),
  });
  return [
    byTag('payload', config.retention.payloadDays),
    byTag('staging', STAGING_RETENTION_DAYS),
    // Q-703: no default archive retention; the environment config must set it.
    byTag('archive', config.retention.archiveDays),
    {
      id: 'expire-noncurrent-versions',
      noncurrentVersionExpiration: Duration.days(config.retention.noncurrentVersionDays),
      expiredObjectDeleteMarker: true,
      abortIncompleteMultipartUploadAfter: Duration.days(1),
    },
  ];
}

/** The payload bucket `spur-<env>-payloads` (section 7). */
export class StorageStack extends SpurStack {
  readonly payloadBucket: Bucket;

  constructor(scope: Construct, id: string, props: StorageStackProps) {
    super(scope, id, props);
    const { config } = props;
    this.payloadBucket = new Bucket(this, 'PayloadBucket', {
      bucketName: config.payloadBucketName,
      encryption: BucketEncryption.KMS,
      encryptionKey: props.key,
      bucketKeyEnabled: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      versioned: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: removalPolicyOf(config),
      lifecycleRules: lifecycleRules(config),
      cors: [
        {
          // Presigned PUT of staged uploads and presigned GET of downloads (Q-073, CR-025).
          allowedMethods: [HttpMethods.PUT, HttpMethods.GET, HttpMethods.HEAD],
          allowedOrigins: config.consoleOrigins,
          allowedHeaders: ['content-type', 'x-amz-meta-filename', 'x-amz-tagging'],
          exposedHeaders: ['etag'],
          maxAge: 3600,
        },
      ],
    });
    // WP-602c deliverable 3: object events go to EventBridge, where one rule picks the inbox keys
    // (`t/*/inbox/*`) for `job-ingest`. Set on the L1 bucket: CDK's `eventBridgeEnabled` would add
    // a custom resource whose role may write notifications of every bucket.
    const cfn = this.payloadBucket.node.defaultChild as CfnBucket;
    cfn.notificationConfiguration = { eventBridgeConfiguration: { eventBridgeEnabled: true } };
  }
}
