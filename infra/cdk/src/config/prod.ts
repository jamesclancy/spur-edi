import type { EnvironmentConfigInput } from './schema.ts';

export const prod: EnvironmentConfigInput = {
  envName: 'prod',
  // Placeholders: see test.ts.
  account: '000000000000',
  region: 'us-east-1',
  availabilityZones: ['us-east-1a', 'us-east-1b', 'us-east-1c'],
  vpcCidr: '10.30.0.0/16',
  natGateways: 3,
  retention: {
    payloadDays: 90,
    // Q-703: no default archive retention; each environment sets its own. Values decided in Q-711.
    archiveDays: 2555,
    noncurrentVersionDays: 30,
  },
  consoleOrigins: ['https://console.spur.invalid'],
  deletionProtection: true,
  removalPolicy: 'retain',
};
