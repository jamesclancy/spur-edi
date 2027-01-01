import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENT_NAMES,
  ENVIRONMENTS,
  EnvironmentConfigError,
  loadEnvironmentConfig,
  parseEnvironmentConfig,
} from '../src/config/index.ts';

const valid = () => structuredClone(ENVIRONMENTS.test) as Record<string, unknown>;

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EnvironmentConfigError);
    return (error as Error).message;
  }
  throw new Error('expected the config to be refused');
}

describe('REQ-CON-003 environment config', () => {
  it.each(ENVIRONMENT_NAMES)('REQ-CON-003 the committed %s config is valid', (name) => {
    const config = loadEnvironmentConfig(name);
    expect(config.envName).toBe(name);
    expect(config.availabilityZones.length).toBeGreaterThanOrEqual(2);
    expect(config.natGateways).toBe(config.availabilityZones.length);
  });

  it('WP-605 section 16 the ADOT layer must be a layer version in the region, and periods whole minutes', () => {
    const observability = valid().observability as Record<string, unknown>;
    const withObs = (patch: Record<string, unknown>) => ({
      ...valid(),
      observability: { ...observability, ...patch },
    });
    const elsewhere =
      'arn:aws:lambda:eu-west-1:901920570463:layer:aws-otel-nodejs-arm64-ver-1-30-2:6';
    expect(messageOf(() => parseEnvironmentConfig(withObs({ adotLayerArn: elsewhere })))).toMatch(
      /observability\.adotLayerArn: must be a layer in us-east-1/,
    );
    expect(
      messageOf(() => parseEnvironmentConfig(withObs({ adotLayerArn: 'aws-otel-nodejs' }))),
    ).toMatch(/observability\.adotLayerArn/);
    expect(messageOf(() => parseEnvironmentConfig(withObs({ periodSeconds: 90 })))).toMatch(
      /observability\.periodSeconds/,
    );
    // Q-810: Metrics Insights reads three hours of data at most.
    expect(
      messageOf(() => parseEnvironmentConfig(withObs({ channelPollWindowSeconds: 14_400 }))),
    ).toMatch(/observability\.channelPollWindowSeconds/);
    expect(messageOf(() => parseEnvironmentConfig(withObs({ alarmEmails: ['ops'] })))).toMatch(
      /observability\.alarmEmails/,
    );
  });

  it('REQ-CON-003 AC9 a bad CIDR fails with a message naming vpcCidr', () => {
    const config = { ...valid(), vpcCidr: '10.0.0.300/16' };
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/vpcCidr/);
    const tooSmall = { ...valid(), vpcCidr: '10.0.0.0/28' };
    expect(messageOf(() => parseEnvironmentConfig(tooSmall))).toMatch(/vpcCidr/);
  });

  it('REQ-CON-003 AC9 NFR-07 one AZ fails with a message naming availabilityZones', () => {
    const config = { ...valid(), availabilityZones: ['us-east-1a'], natGateways: 1 };
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/availabilityZones/);
  });

  it('REQ-CON-003 AC9 an AZ outside the region fails naming availabilityZones', () => {
    const config = { ...valid(), availabilityZones: ['us-east-1a', 'eu-west-1b'] };
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/availabilityZones/);
  });

  it('REQ-ARC-004 AC9 a NAT count other than one per AZ fails naming natGateways', () => {
    const config = { ...valid(), natGateways: 1 };
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/natGateways/);
  });

  it('REQ-BLOB-003 Q-703 AC7 AC9 a config without archive days fails naming retention.archiveDays', () => {
    const config = valid();
    const retention = { ...(config.retention as Record<string, unknown>) };
    delete retention.archiveDays;
    config.retention = retention;
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/retention\.archiveDays/);
  });

  it('REQ-BLOB-003 AC7 payload retention defaults to 90 days', () => {
    const config = valid();
    const retention = { ...(config.retention as Record<string, unknown>) };
    delete retention.payloadDays;
    config.retention = retention;
    expect(parseEnvironmentConfig(config).retention.payloadDays).toBe(90);
  });

  it('REQ-CON-003 AC9 a missing noncurrent-version window fails naming it', () => {
    const config = valid();
    const retention = { ...(config.retention as Record<string, unknown>) };
    delete retention.noncurrentVersionDays;
    config.retention = retention;
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(
      /retention\.noncurrentVersionDays/,
    );
  });

  it('NFR-12 AC6 staging and prod must retain resources and protect stacks', () => {
    const staging = { ...structuredClone(ENVIRONMENTS.staging), removalPolicy: 'destroy' };
    expect(messageOf(() => parseEnvironmentConfig(staging))).toMatch(/removalPolicy/);
    const prod = { ...structuredClone(ENVIRONMENTS.prod), deletionProtection: false };
    expect(messageOf(() => parseEnvironmentConfig(prod))).toMatch(/deletionProtection/);
  });

  it('REQ-CON-003 AC9 a bad account id, bucket name or console origin names the field', () => {
    expect(messageOf(() => parseEnvironmentConfig({ ...valid(), account: '12' }))).toMatch(
      /account/,
    );
    expect(
      messageOf(() => parseEnvironmentConfig({ ...valid(), payloadBucketName: 'Bad_Name' })),
    ).toMatch(/payloadBucketName/);
    expect(
      messageOf(() =>
        parseEnvironmentConfig({ ...valid(), consoleOrigins: ['http://console.example.com'] }),
      ),
    ).toMatch(/consoleOrigins/);
  });

  it('REQ-CON-003 the message names the environment', () => {
    expect(messageOf(() => parseEnvironmentConfig({ ...valid(), vpcCidr: 'x' }))).toMatch(/"test"/);
  });

  it('REQ-CON-003 overrides replace account, region and AZs, and are validated too', () => {
    const config = loadEnvironmentConfig('test', {
      account: '123456789012',
      region: 'us-east-1',
      availabilityZones: ['us-east-1c', 'us-east-1d'],
    });
    expect(config.account).toBe('123456789012');
    expect(config.availabilityZones).toEqual(['us-east-1c', 'us-east-1d']);
    expect(messageOf(() => loadEnvironmentConfig('test', { region: 'eu-west-1' }))).toMatch(
      /availabilityZones/,
    );
    // Q-777: the edge stacks need us-east-1 (CloudFront certificates, CLOUDFRONT web ACLs).
    expect(
      messageOf(() =>
        loadEnvironmentConfig('test', {
          region: 'eu-west-1',
          availabilityZones: ['eu-west-1a', 'eu-west-1b'],
        }),
      ),
    ).toMatch(/region: must be us-east-1/);
  });

  it('REQ-CON-003 an unknown environment name is refused', () => {
    expect(messageOf(() => loadEnvironmentConfig('dev'))).toMatch(/test, staging, prod/);
  });

  it('REQ-CON-003 the payload bucket name defaults to spur-<env>-payloads', () => {
    expect(loadEnvironmentConfig('staging').payloadBucketName).toBe('spur-staging-payloads');
  });
});

describe('WP-601b data store config', () => {
  const withDatabase = (base: Record<string, unknown>, patch: Record<string, unknown>) => ({
    ...base,
    database: { ...(base.database as Record<string, unknown>), ...patch },
  });
  const withSearch = (base: Record<string, unknown>, patch: Record<string, unknown>) => ({
    ...base,
    search: { ...(base.search as Record<string, unknown>), ...patch },
  });
  const prodInput = () => structuredClone(ENVIRONMENTS.prod) as Record<string, unknown>;

  it('NFR-12 AC3 prod backup retention other than 35 days fails naming database.backupRetentionDays', () => {
    const config = withDatabase(prodInput(), { backupRetentionDays: 7 });
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(
      /database\.backupRetentionDays/,
    );
  });

  it('REQ-CON-003 AC1 an engine version outside PostgreSQL 17 fails naming database.engineVersion', () => {
    const config = withDatabase(valid(), { engineVersion: '16.4' });
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/database\.engineVersion/);
  });

  it('REQ-CON-003 AC1 min capacity above max fails naming database.minCapacity', () => {
    const config = withDatabase(valid(), { minCapacity: 8, maxCapacity: 4 });
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/database\.minCapacity/);
  });

  it('NFR-07 AC6 data nodes not spread evenly over the AZs fail naming search.dataNodes', () => {
    const config = withSearch(valid(), { dataNodes: 3 });
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/search\.dataNodes/);
  });

  it('NFR-07 AC6 dedicated master nodes need both a count and a type', () => {
    const config = withSearch(valid(), { masterNodes: 3 });
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(
      /search\.masterNodeInstanceType/,
    );
  });

  it('NFR-07 AC6 more than three AZs fails naming search, since zone awareness spans at most three', () => {
    const config = {
      ...valid(),
      availabilityZones: ['us-east-1a', 'us-east-1b', 'us-east-1c', 'us-east-1d'],
      natGateways: 4,
      search: { ...(valid().search as Record<string, unknown>), dataNodes: 4 },
    };
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/search/);
  });
});

describe('WP-602 function config', () => {
  it('section 4 a channel-test timeout over 25 s fails naming functions.channelTest', () => {
    const config = valid();
    const functions = structuredClone(config.functions) as Record<string, Record<string, number>>;
    (functions.channelTest as Record<string, number>).timeoutSeconds = 60;
    config.functions = functions;
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/functions\.channelTest/);
  });

  it('section 4 a reserved concurrency below 2 fails naming functions.deliver', () => {
    const config = valid();
    const functions = structuredClone(config.functions) as Record<string, Record<string, number>>;
    (functions.deliver as Record<string, number>).reservedConcurrency = 1;
    config.functions = functions;
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/functions\.deliver/);
  });

  it('REQ-CON-003 a log retention CloudWatch does not accept fails naming logRetentionDays', () => {
    const config = { ...valid(), logRetentionDays: 10 };
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/logRetentionDays/);
  });

  it('REQ-SEC-012 channelAllowedNetworks defaults to none and refuses a non-CIDR', () => {
    expect(loadEnvironmentConfig('test').channelAllowedNetworks).toEqual([]);
    const config = { ...valid(), channelAllowedNetworks: ['not-a-cidr'] };
    expect(messageOf(() => parseEnvironmentConfig(config))).toMatch(/channelAllowedNetworks/);
  });
});

describe('WP-844 optional Transfer Family server', () => {
  const STAGING_TRANSFER = () =>
    structuredClone((ENVIRONMENTS.staging as { inbound: { transfer: unknown } }).inbound.transfer);
  const withTransfer = (transfer: unknown) => {
    const base = valid() as { inbound: Record<string, unknown> };
    return { ...base, inbound: { ...base.inbound, transfer } };
  };

  it('WP-844 AC1 the committed test config has no Transfer server; staging and prod keep SFTP and AS2', () => {
    expect(loadEnvironmentConfig('test').inbound.transfer).toBeUndefined();
    for (const name of ['staging', 'prod'] as const) {
      expect(loadEnvironmentConfig(name).inbound.transfer?.protocols).toEqual(['SFTP', 'AS2']);
    }
  });

  it('WP-844 AC1 a config without inbound.transfer parses, and a present block keeps its rules', () => {
    expect(parseEnvironmentConfig(withTransfer(undefined)).inbound.transfer).toBeUndefined();
    const on = parseEnvironmentConfig(withTransfer(STAGING_TRANSFER())).inbound.transfer;
    expect(on?.protocols).toEqual(['SFTP', 'AS2']);
    expect(
      messageOf(() =>
        parseEnvironmentConfig(withTransfer({ ...(STAGING_TRANSFER() as object), protocols: [] })),
      ),
    ).toMatch(/inbound\.transfer\.protocols/);
    expect(
      messageOf(() =>
        parseEnvironmentConfig(
          withTransfer({ ...(STAGING_TRANSFER() as object), ingressCidrs: [] }),
        ),
      ),
    ).toMatch(/inbound\.transfer\.ingressCidrs/);
  });
});
