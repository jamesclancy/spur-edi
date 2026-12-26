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
  deletionProtection: true,
  removalPolicy: 'retain',
};
