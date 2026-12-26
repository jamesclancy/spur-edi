import { type App, Tags } from 'aws-cdk-lib';
import type { EnvironmentConfig } from './config/index.ts';
import { KeysStack } from './stacks/keys-stack.ts';
import { NetworkStack } from './stacks/network-stack.ts';
import { StorageStack } from './stacks/storage-stack.ts';

/**
 * Context every spur app is built with. Cross-stack references stay strong (an export cannot be
 * removed while a later stack imports it), set explicitly so synth does not warn.
 */
export const SPUR_APP_CONTEXT: Readonly<Record<string, unknown>> = {
  '@aws-cdk/core:defaultCrossStackReferences': 'strong',
};

export interface SpurStacks {
  readonly keys: KeysStack;
  readonly network: NetworkStack;
  readonly storage: StorageStack;
}

/**
 * Adds one environment's stacks to the app, named `spur-<env>-<stack>`. Every resource is
 * tagged `spur:env` and `spur:component` for cost allocation (NFR-10).
 */
export function buildSpurApp(app: App, config: EnvironmentConfig): SpurStacks {
  const env = { account: config.account, region: config.region };
  const common = { env, config, terminationProtection: config.deletionProtection };
  const name = (stack: string) => `spur-${config.envName}-${stack}`;

  const keys = new KeysStack(app, name('keys'), {
    ...common,
    description: `spur ${config.envName}: customer-managed KMS key`,
  });
  const network = new NetworkStack(app, name('network'), {
    ...common,
    description: `spur ${config.envName}: VPC, NAT Elastic IPs, channel subnets`,
  });
  const storage = new StorageStack(app, name('storage'), {
    ...common,
    key: keys.key,
    description: `spur ${config.envName}: payload bucket`,
  });

  const stacks: SpurStacks = { keys, network, storage };
  for (const [component, stack] of Object.entries(stacks)) {
    Tags.of(stack).add('spur:env', config.envName);
    Tags.of(stack).add('spur:component', component);
  }
  return stacks;
}
