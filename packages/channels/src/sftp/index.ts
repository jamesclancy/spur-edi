import type { ChannelRegistry } from '../registry.ts';
import { createSftpInboundAdapter, type SftpAdapterOptions } from './inbound.ts';
import { createSftpOutboundAdapter } from './outbound.ts';

export * from './client.ts';
export * from './host-key.ts';
export * from './inbound.ts';
export * from './outbound.ts';
export * from './settings.ts';

/**
 * Registers `sftp` in both directions (section 11). `options.destinations` is required
 * (REQ-SEC-012, CR-038), so a registry built without a policy does not type-check.
 */
export function registerSftpChannel(
  registry: Pick<ChannelRegistry, 'registerInbound' | 'registerOutbound'>,
  options: SftpAdapterOptions,
): void {
  registry.registerInbound(createSftpInboundAdapter(options));
  registry.registerOutbound(createSftpOutboundAdapter(options));
}
