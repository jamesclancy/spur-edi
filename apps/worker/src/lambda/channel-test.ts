// Entry point of the connection test the API invokes under `aws` (Q-725); WP-602 places it in a
// function in the channel subnets and lets only the API role invoke it.
import { SpurError } from '@spur/domain';
import { container } from './container.ts';

if (!('channelTest' in container)) {
  throw new SpurError('CONFIG_INVALID', 'The connection test function needs SPUR_RUNTIME=aws', {
    details: { variable: 'SPUR_RUNTIME' },
  });
}

export const handler = container.channelTest;
