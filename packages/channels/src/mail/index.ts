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

export interface MailChannelOptions {
  imap?: ImapAdapterOptions;
  pop3?: Pop3AdapterOptions;
  sesIn?: SesInAdapterOptions;
}

/** Registers `smtp` (out) and `imap`, `pop3`, `ses-in` (in), section 11. */
export function registerMailChannels(
  registry: Pick<ChannelRegistry, 'registerInbound' | 'registerOutbound'>,
  options: MailChannelOptions = {},
): void {
  registry.registerOutbound(createSmtpOutboundAdapter());
  registry.registerInbound(createImapInboundAdapter(options.imap));
  registry.registerInbound(createPop3InboundAdapter(options.pop3));
  registry.registerInbound(createSesInInboundAdapter(options.sesIn));
}
