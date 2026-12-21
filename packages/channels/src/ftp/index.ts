import type { ChannelRegistry } from '../registry.ts';
import type { InboundChannelAdapter, OutboundChannelAdapter } from '../types.ts';
import { createFtpInboundAdapter } from './inbound.ts';
import { createFtpOutboundAdapter } from './outbound.ts';
import { basicFtpClientFactory, type FtpClientFactory } from './session.ts';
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

export interface FtpChannelOptions {
  /** Client factory; defaults to basic-ftp. Tests pass a stub or an instrumented client. */
  clientFactory?: FtpClientFactory;
}

/** The `ftp` and `ftps` adapters, in and out (section 11, WP-404). */
export function createFtpChannelAdapters(options: FtpChannelOptions = {}): FtpChannelAdapters {
  const factory = options.clientFactory ?? basicFtpClientFactory;
  return {
    ftpInbound: createFtpInboundAdapter('ftp', ftpInboundSettingsSchema, factory),
    ftpOutbound: createFtpOutboundAdapter('ftp', ftpOutboundSettingsSchema, factory),
    ftpsInbound: createFtpInboundAdapter('ftps', ftpsInboundSettingsSchema, factory),
    ftpsOutbound: createFtpOutboundAdapter('ftps', ftpsOutboundSettingsSchema, factory),
  };
}

/** Registers `ftp` and `ftps`, both directions, in the channel registry. */
export function registerFtpChannels(
  registry: Pick<ChannelRegistry, 'registerInbound' | 'registerOutbound'>,
  options: FtpChannelOptions = {},
): FtpChannelAdapters {
  const adapters = createFtpChannelAdapters(options);
  registry.registerInbound(adapters.ftpInbound);
  registry.registerOutbound(adapters.ftpOutbound);
  registry.registerInbound(adapters.ftpsInbound);
  registry.registerOutbound(adapters.ftpsOutbound);
  return adapters;
}
