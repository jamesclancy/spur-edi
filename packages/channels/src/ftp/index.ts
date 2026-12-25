import { type DestinationOptions, withDestinationHost } from '../destination/index.ts';
import type { ChannelRegistry } from '../registry.ts';
import type { InboundChannelAdapter, OutboundChannelAdapter } from '../types.ts';
import { createFtpInboundAdapter } from './inbound.ts';
import { createFtpOutboundAdapter } from './outbound.ts';
import { basicFtpClientFactory, type FtpClientFactory, type FtpSessionDeps } from './session.ts';
import {
  type FtpInboundSettings,
  type FtpOutboundSettings,
  type FtpsInboundSettings,
  type FtpsOutboundSettings,
  ftpInboundSettingsSchema,
  ftpOutboundSettingsSchema,
  ftpsInboundSettingsSchema,
  ftpsOutboundSettingsSchema,
} from './settings.ts';

export * from './session.ts';
export * from './settings.ts';

export interface FtpChannelAdapters {
  ftpInbound: InboundChannelAdapter<FtpInboundSettings>;
  ftpOutbound: OutboundChannelAdapter<FtpOutboundSettings>;
  ftpsInbound: InboundChannelAdapter<FtpsInboundSettings>;
  ftpsOutbound: OutboundChannelAdapter<FtpsOutboundSettings>;
}

export interface FtpChannelOptions extends DestinationOptions {
  /** Client factory; defaults to basic-ftp. Tests pass a stub or an instrumented client. */
  clientFactory?: FtpClientFactory;
}

/**
 * The `ftp` and `ftps` adapters, in and out (section 11, WP-404). `options.destinations` is
 * required (REQ-SEC-012, CR-038): it checks every control and data connection, and the settings
 * schemas refuse a literal `host` address it refuses.
 */
export function createFtpChannelAdapters(options: FtpChannelOptions): FtpChannelAdapters {
  const policy = options.destinations;
  const deps: FtpSessionDeps = {
    clientFactory: options.clientFactory ?? basicFtpClientFactory,
    destinations: policy,
    ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
  };
  return {
    ftpInbound: createFtpInboundAdapter(
      'ftp',
      withDestinationHost(ftpInboundSettingsSchema, policy),
      deps,
    ),
    ftpOutbound: createFtpOutboundAdapter(
      'ftp',
      withDestinationHost(ftpOutboundSettingsSchema, policy),
      deps,
    ),
    ftpsInbound: createFtpInboundAdapter(
      'ftps',
      withDestinationHost(ftpsInboundSettingsSchema, policy),
      deps,
    ),
    ftpsOutbound: createFtpOutboundAdapter(
      'ftps',
      withDestinationHost(ftpsOutboundSettingsSchema, policy),
      deps,
    ),
  };
}

/** Registers `ftp` and `ftps`, both directions, in the channel registry. */
export function registerFtpChannels(
  registry: Pick<ChannelRegistry, 'registerInbound' | 'registerOutbound'>,
  options: FtpChannelOptions,
): FtpChannelAdapters {
  const adapters = createFtpChannelAdapters(options);
  registry.registerInbound(adapters.ftpInbound);
  registry.registerOutbound(adapters.ftpOutbound);
  registry.registerInbound(adapters.ftpsInbound);
  registry.registerOutbound(adapters.ftpsOutbound);
  return adapters;
}
