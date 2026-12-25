import {
  type ChannelRegistry,
  createChannelRegistry,
  type DestinationPolicy,
  type DestinationResolver,
  registerAs2Channel,
  registerFtpChannels,
  registerHttpChannels,
  registerLocaldirChannel,
  registerMailChannels,
  registerS3Channel,
  registerSftpChannel,
} from '@spur/channels';
import { createChannelSettingsRegistry, SpurError } from '@spur/domain';
import type { Clock } from '@spur/ports';

/** What a connection test of a channel type without its AWS client reports. */
const notWired = (type: string) => (): never => {
  throw new SpurError('CONFIG_INVALID', `This server has no ${type} client configured`);
};

/**
 * Every channel type of section 11, for settings checks, secret fields and `testChannel`. The
 * AWS clients behind `s3` and `as2` live in packages/adapters-aws and are wired with the AWS
 * adapter set (WP-604); until then those types save but their connection test fails with a typed
 * error, as `ses-in` does without an inbox. `localdir` reads the server's own disk, so it exists
 * in development only.
 *
 * `destinations` is the policy of `destinationPolicyFor(SPUR_RUNTIME, SPUR_CHANNEL_ALLOWED_NETWORKS)`
 * (REQ-SEC-012, CR-038): it applies to every host-based type, at save and at connect, and so to
 * `testChannel`, which runs in this process. `resolve` replaces the system resolver in tests.
 */
export function apiChannelRegistry(options: {
  clock: Clock;
  localdir: boolean;
  destinations: DestinationPolicy;
  resolve?: DestinationResolver;
}): ChannelRegistry {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  const destinations = {
    destinations: options.destinations,
    ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
  };
  registerHttpChannels(registry, { clock: options.clock, ...destinations });
  registerSftpChannel(registry, destinations);
  registerFtpChannels(registry, destinations);
  registerMailChannels(registry, destinations);
  registerS3Channel(registry, { clientFactory: notWired('s3') });
  registerAs2Channel(registry, {
    transport: { startSend: notWired('as2'), describeConnector: notWired('as2') },
    resolveObjectKey: notWired('as2'),
  });
  if (options.localdir) registerLocaldirChannel(registry);
  return registry;
}
