import {
  type ChannelRegistry,
  createChannelRegistry,
  registerAs2Channel,
  registerFtpChannels,
  registerHttpChannels,
  registerLocaldirChannel,
  registerMailChannels,
  registerS3Channel,
  registerSftpChannel,
} from '@spur/channels';
import { createChannelSettingsRegistry } from '@spur/domain';

const unused = (): never => {
  throw new Error('Form schema registry adapters never run');
};

/**
 * Every channel type packages/channels provides, registered only to read their settings and
 * secret schemas (REQ-WEB-009). The adapters' runtime dependencies are inert stand-ins.
 */
export function createFormRegistry(): ChannelRegistry {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerHttpChannels(registry, {
    clock: { now: () => new Date(0) },
    // WP-531: forms read the schema only; the policy does not change its shape.
    destinations: { enforce: false, allowedNetworks: [] },
  });
  registerLocaldirChannel(registry);
  registerS3Channel(registry, { clientFactory: unused });
  registerSftpChannel(registry);
  registerFtpChannels(registry);
  registerAs2Channel(registry, { transport: unused as never, resolveObjectKey: unused });
  registerMailChannels(registry, {
    imap: { connect: unused },
    pop3: { connect: unused },
    sesIn: { inbox: { bucket: 'unused', region: 'unused', clientFactory: unused } },
  });
  return registry;
}
