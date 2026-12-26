import type { EnvironmentConfigInput } from './schema.ts';

/** The `test` account: where main deploys once deploys are enabled (Q-690). */
export const test: EnvironmentConfigInput = {
  envName: 'test',
  // Placeholders: the real account and region come from `-c account=` / `-c region=` or
  // SPUR_AWS_ACCOUNT_ID / SPUR_AWS_REGION at deploy time. Nothing here is a secret.
  account: '000000000000',
  region: 'us-east-1',
  availabilityZones: ['us-east-1a', 'us-east-1b'],
  vpcCidr: '10.10.0.0/16',
  natGateways: 2,
  retention: {
    payloadDays: 90,
    // Q-703: no default archive retention; each environment sets its own. Values decided in Q-711.
    archiveDays: 30,
    noncurrentVersionDays: 7,
  },
  // Placeholder until WP-603 sets the console domain; override with `-c consoleOrigin=`.
  consoleOrigins: ['https://console.test.spur.invalid'],
  database: {
    engineVersion: '17.9',
    minCapacity: 0.5,
    maxCapacity: 4,
    backupRetentionDays: 7,
  },
  search: {
    engineVersion: '3.7',
    dataNodes: 2,
    dataNodeInstanceType: 't3.medium.search',
    volumeSizeGiB: 20,
  },
  deletionProtection: false,
  removalPolicy: 'destroy',
};
