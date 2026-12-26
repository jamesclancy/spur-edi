import type { EnvironmentConfigInput } from './schema.ts';

export const staging: EnvironmentConfigInput = {
  envName: 'staging',
  // Placeholders: see test.ts.
  account: '000000000000',
  region: 'us-east-1',
  availabilityZones: ['us-east-1a', 'us-east-1b'],
  vpcCidr: '10.20.0.0/16',
  natGateways: 2,
  retention: {
    payloadDays: 90,
    // Q-703: no default archive retention; each environment sets its own. Values decided in Q-711.
    archiveDays: 30,
    noncurrentVersionDays: 7,
  },
  consoleOrigins: ['https://console.staging.spur.invalid'],
  database: {
    engineVersion: '17.9',
    minCapacity: 0.5,
    maxCapacity: 8,
    backupRetentionDays: 14,
  },
  search: {
    engineVersion: '3.7',
    dataNodes: 2,
    dataNodeInstanceType: 'm7g.large.search',
    volumeSizeGiB: 50,
  },
  functions: {
    pollChannel: { memoryMiB: 1024, timeoutSeconds: 300, reservedConcurrency: 10 },
    process: { memoryMiB: 1024, timeoutSeconds: 300 },
    flush: { memoryMiB: 1024, timeoutSeconds: 300 },
    deliver: { memoryMiB: 1024, timeoutSeconds: 300, reservedConcurrency: 10 },
    housekeeping: { memoryMiB: 512, timeoutSeconds: 300 },
    indexer: { memoryMiB: 512, timeoutSeconds: 60 },
    channelTest: { memoryMiB: 512, timeoutSeconds: 25 },
    jobIngest: { memoryMiB: 1024, timeoutSeconds: 300 },
    api: { memoryMiB: 1024, timeoutSeconds: 29, provisionedConcurrency: 0 },
    inboundHttp: { memoryMiB: 1024, timeoutSeconds: 29 },
    migrate: { memoryMiB: 512, timeoutSeconds: 600 },
  },
  inbound: {
    transfer: {
      protocols: ['SFTP', 'AS2'],
      endpoint: 'internet-facing',
      securityPolicy: 'TransferSecurityPolicy-2024-01',
      // Partners connect from anywhere unless the operator narrows this.
      ingressCidrs: ['0.0.0.0/0'],
    },
    // Inactive, no domain and no mailbox until WP-603 sets the mail domain.
    ses: { active: false, domains: [], mailboxes: [] },
  },
  logRetentionDays: 90,
  indexerStream: { batchSize: 100, maxBatchingWindowSeconds: 1, retryAttempts: 10 },
  // Placeholders until WP-603 and WP-603b set the domain and Cognito (Q-730).
  mailSender: 'noreply@staging.spur.invalid',
  oidc: { issuer: 'https://auth.staging.spur.invalid', audience: 'spur-staging' },
  deletionProtection: true,
  removalPolicy: 'retain',
};
