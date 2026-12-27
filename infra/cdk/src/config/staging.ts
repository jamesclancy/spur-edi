import { ADOT_LAYER_ARN, type EnvironmentConfigInput } from './schema.ts';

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
    analytics: { memoryMiB: 512, timeoutSeconds: 60 },
    channelTest: { memoryMiB: 512, timeoutSeconds: 25 },
    jobIngest: { memoryMiB: 1024, timeoutSeconds: 300 },
    api: { memoryMiB: 1024, timeoutSeconds: 29, provisionedConcurrency: 0 },
    inboundHttp: { memoryMiB: 1024, timeoutSeconds: 29 },
    import: { memoryMiB: 1024, timeoutSeconds: 600 },
    migrate: { memoryMiB: 512, timeoutSeconds: 600 },
    webServer: { memoryMiB: 1024, timeoutSeconds: 30 },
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
  // CR-044 open points 2 and 4: a 2 GiB large-file cap; the task stops after 3.5 hours, inside
  // the 4-hour lease of its job.
  largeFiles: {
    maxFileBytes: 2 * 1024 ** 3,
    task: { cpu: 2048, memoryMiB: 8192, ephemeralStorageGiB: 50, timeoutSeconds: 12_600 },
  },
  logRetentionDays: 90,
  observability: {
    // Subscribed by the operator; none committed.
    alarmEmails: [],
    periodSeconds: 300,
    channelPollWindowSeconds: 3600,
    // Q-811: the ADOT JavaScript layer for arm64, pinned; confirm the release at G6.
    adotLayerArn: ADOT_LAYER_ARN,
  },
  indexerStream: { batchSize: 100, maxBatchingWindowSeconds: 1, retryAttempts: 10 },
  // WP-609: the analytics tables, Firehose buffering and the Athena scan limit per query.
  analytics: {
    versioned: true,
    resultsDays: 30,
    errorDays: 30,
    noncurrentVersionDays: 7,
    bufferIntervalSeconds: 300,
    bufferSizeMiB: 128,
    stream: { batchSize: 500, maxBatchingWindowSeconds: 5, retryAttempts: 10 },
    bytesScannedCutoffBytes: 100 * 1024 ** 3,
  },
  // Q-730: the sender is in the environment's zone (a placeholder until the first deploy, Q-776).
  mailSender: 'noreply@staging.spur.invalid',
  // WP-603b: the Cognito user pool. SPUR_OIDC_* and the console's OIDC_* come from it (Q-730).
  // The domain prefix is global to the region; the spec owner may change it before the first
  // deploy (Q-776).
  auth: {
    selfSignUp: false,
    domain: { prefix: 'spur-staging' },
    threatProtection: 'audit',
    // A shorter refresh than the 30-day default for an admin console (PR #350 review).
    tokenValidity: { refreshTokenDays: 7 },
    identityProviders: [],
  },
  // Q-776: placeholders under the reserved .invalid domain until the spec owner names the
  // real zone. consoleOrigins must include the console's origin.
  domains: {
    hostedZoneId: 'Z0000000000PLACEHOLDER',
    zoneName: 'staging.spur.invalid',
    console: 'console.staging.spur.invalid',
    api: 'api.staging.spur.invalid',
  },
  // Q-694 point 3: the documented defaults, spelt out.
  edge: {
    waf: {
      inboundPerPathLimit: 600,
      perIpLimit: 3000,
      consolePerIpLimit: 3000,
      evaluationWindowSeconds: 300,
    },
    throttle: { rateLimit: 500, burstLimit: 1000 },
  },
  mtls: { domain: 'mtls.staging.spur.invalid', truststoreKey: 'truststore.pem' },
  deletionProtection: true,
  removalPolicy: 'retain',
};
