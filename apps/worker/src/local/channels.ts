import {
  type ChannelRegistry,
  createChannelRegistry,
  registerLocaldirChannel,
  registerS3Channel,
  type S3ClientFactory,
} from '@spur/channels';
import { createChannelSettingsRegistry } from '@spur/domain';

/**
 * The channel types a local worker registers: `localdir` always, and `s3` under
 * `SPUR_RUNTIME=local`, where the bucket is the compose stack's and its endpoint may be overridden.
 * The worker's stage handlers and its run functions share one registry, and `spur run` builds the
 * same one, so `runRoute` refuses a route exactly when this worker could not poll it (Q-302 point 1).
 */
export function buildLocalChannelRegistry(
  runtime: 'local' | 'memory',
  s3: S3ClientFactory,
): ChannelRegistry {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerLocaldirChannel(registry);
  if (runtime === 'local') {
    registerS3Channel(registry, { clientFactory: s3, allowEndpointOverride: true });
  }
  return registry;
}
