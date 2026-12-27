import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import { RETENTION_TAG_KEY } from '../src/stacks/storage-stack.ts';
import { ENVIRONMENT_NAMES, stubTaskImage, synthEnvironment } from './synth.ts';

type Rule = {
  Id: string;
  Status: string;
  TagFilters?: { Key: string; Value: string }[];
  ExpirationInDays?: number;
  NoncurrentVersionExpiration?: { NoncurrentDays: number };
};

describe.each(ENVIRONMENT_NAMES)('storage stack (%s)', (name) => {
  const config = loadEnvironmentConfig(name);

  it('REQ-SEC-004 NFR-12 REQ-BLOB-001 AC6 the payload bucket: SSE-KMS, no public access, versioned', () => {
    const { storage } = synthEnvironment(name).templates;
    storage.resourceCountIs('AWS::S3::Bucket', 1);
    storage.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: `spur-${name}-payloads`,
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          {
            BucketKeyEnabled: true,
            ServerSideEncryptionByDefault: {
              SSEAlgorithm: 'aws:kms',
              KMSMasterKeyID: Match.objectLike({
                'Fn::ImportValue': Match.stringLikeRegexp('keys'),
              }),
            },
          },
        ],
      },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      VersioningConfiguration: { Status: 'Enabled' },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
    });
  });

  it('REQ-SEC-004 AC6 the bucket policy denies requests without TLS and below TLS 1.2', () => {
    const { storage } = synthEnvironment(name).templates;
    storage.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Action: 's3:*',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
          Match.objectLike({
            Effect: 'Deny',
            Action: 's3:*',
            Condition: { NumericLessThan: { 's3:TlsVersion': 1.2 } },
          }),
        ]),
      },
    });
  });

  it('NFR-12 AC6 the bucket is retained on stack deletion in staging and prod', () => {
    const { storage } = synthEnvironment(name).templates;
    const policy = name === 'test' ? 'Delete' : 'Retain';
    storage.hasResource('AWS::S3::Bucket', { DeletionPolicy: policy, UpdateReplacePolicy: policy });
  });

  it('REQ-BLOB-003 Q-073 Q-703 AC7 tag-filtered lifecycle rules and noncurrent-version expiry', () => {
    const { storage } = synthEnvironment(name).templates;
    const bucket = Object.values(
      storage.findResources('AWS::S3::Bucket') as Record<
        string,
        { Properties: { LifecycleConfiguration: { Rules: Rule[] } } }
      >,
    )[0];
    const rules = bucket?.Properties.LifecycleConfiguration.Rules ?? [];
    const byTag = (value: string) =>
      rules.find((r) => r.TagFilters?.length === 1 && r.TagFilters[0]?.Value === value);
    for (const rule of rules) expect(rule.Status).toBe('Enabled');
    expect(byTag('payload')).toMatchObject({
      TagFilters: [{ Key: RETENTION_TAG_KEY, Value: 'payload' }],
      ExpirationInDays: config.retention.payloadDays,
    });
    expect(byTag('staging')?.ExpirationInDays).toBe(1);
    expect(byTag('archive')?.ExpirationInDays).toBe(config.retention.archiveDays);
    const noncurrent = rules.find((r) => r.NoncurrentVersionExpiration !== undefined);
    expect(noncurrent?.NoncurrentVersionExpiration?.NoncurrentDays).toBe(
      config.retention.noncurrentVersionDays,
    );
    expect(noncurrent?.TagFilters).toBeUndefined();
    // Untagged objects (config snapshots, bundles, test files) never expire.
    expect(
      rules.filter((r) => r.ExpirationInDays !== undefined && r.TagFilters === undefined),
    ).toEqual([]);
  });

  it('REQ-BLOB-003 the retention tag key matches the S3 blob store (WP-604)', () => {
    expect(RETENTION_TAG_KEY).toBe('spur-retention');
  });

  it('Q-073 CORS allows presigned PUT and GET from the console origin only', () => {
    const { storage } = synthEnvironment(name).templates;
    storage.hasResourceProperties('AWS::S3::Bucket', {
      CorsConfiguration: {
        CorsRules: [
          Match.objectLike({
            AllowedMethods: Match.arrayWith(['PUT', 'GET']),
            AllowedOrigins: config.consoleOrigins,
            AllowedHeaders: Match.arrayWith([
              'content-type',
              'x-amz-meta-filename',
              'x-amz-tagging',
            ]),
          }),
        ],
      },
    });
  });

  it('REQ-BLOB-001 the bucket name is overridable in config', async () => {
    const { App } = await import('aws-cdk-lib');
    const { Template } = await import('aws-cdk-lib/assertions');
    const { buildSpurApp } = await import('../src/app.ts');
    const custom = loadEnvironmentConfig(name, { payloadBucketName: `acme-${name}-payloads` });
    const { stubFunctionCode, stubWebCode } = await import('./synth.ts');
    const stacks = buildSpurApp(new App(), custom, {
      functionCode: stubFunctionCode,
      webCode: stubWebCode,
      taskImage: stubTaskImage,
    });
    Template.fromStack(stacks.storage).hasResourceProperties('AWS::S3::Bucket', {
      BucketName: `acme-${name}-payloads`,
    });
    expect(stacks.storage.payloadBucket).toBeDefined();
  });
});
