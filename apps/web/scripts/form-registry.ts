import {
  type ChannelRegistry,
  createChannelRegistry,
  registerAs2Channel,
  registerDatabaseChannel,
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
  // Forms read the schema only; the destination policy does not change its shape (WP-531).
  const destinations = { enforce: false, allowedNetworks: [] };
  registerHttpChannels(registry, { clock: { now: () => new Date(0) }, destinations });
  registerLocaldirChannel(registry);
  registerS3Channel(registry, { clientFactory: unused });
  registerSftpChannel(registry, { destinations });
  registerFtpChannels(registry, { destinations });
  registerDatabaseChannel(registry, { destinations });
  registerAs2Channel(registry, { transport: unused as never, resolveObjectKey: unused });
  registerMailChannels(registry, {
    destinations,
    imap: { connect: unused },
    pop3: { connect: unused },
    sesIn: { inbox: { bucket: 'unused', region: 'unused', clientFactory: unused } },
  });
  return registry;
}
