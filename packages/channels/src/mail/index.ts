import type { DestinationOptions } from '../destination/index.ts';
import { createImapInboundAdapter, type ImapAdapterOptions } from '../imap/adapter.ts';
import { createPop3InboundAdapter, type Pop3AdapterOptions } from '../pop3/adapter.ts';
import type { ChannelRegistry } from '../registry.ts';
import { createSesInInboundAdapter, type SesInAdapterOptions } from '../ses-in/adapter.ts';
import { createSmtpOutboundAdapter } from '../smtp/adapter.ts';

export * from '../imap/adapter.ts';
export * from '../imap/client.ts';
export * from '../pop3/adapter.ts';
export * from '../pop3/client.ts';
export * from '../ses-in/adapter.ts';
export * from '../smtp/adapter.ts';
export * from './inbound.ts';
export * from './mime.ts';
export * from './settings.ts';

/**
 * `destinations` (required, REQ-SEC-012, CR-038) applies to `smtp`, `imap` and `pop3`; `ses-in`
 * takes no partner host.
 */
export interface MailChannelOptions extends DestinationOptions {
  imap?: Omit<ImapAdapterOptions, keyof DestinationOptions>;
  pop3?: Omit<Pop3AdapterOptions, keyof DestinationOptions>;
  sesIn?: SesInAdapterOptions;
}

/** Registers `smtp` (out) and `imap`, `pop3`, `ses-in` (in), section 11. */
export function registerMailChannels(
  registry: Pick<ChannelRegistry, 'registerInbound' | 'registerOutbound'>,
  options: MailChannelOptions,
): void {
  const destinations: DestinationOptions = {
    destinations: options.destinations,
    ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
  };
  registry.registerOutbound(createSmtpOutboundAdapter(destinations));
  registry.registerInbound(createImapInboundAdapter({ ...options.imap, ...destinations }));
  registry.registerInbound(createPop3InboundAdapter({ ...options.pop3, ...destinations }));
  registry.registerInbound(createSesInInboundAdapter(options.sesIn));
}
