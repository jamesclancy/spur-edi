import type { ChannelRegistry } from '../registry.ts';
import { type As2InboundOptions, createAs2InboundAdapter } from './inbound.ts';
import { type As2OutboundOptions, createAs2OutboundAdapter } from './outbound.ts';

export * from './inbound.ts';
export * from './local-stub.ts';
export * from './mdn.ts';
export * from './outbound.ts';
export * from './settings.ts';
export type * from './transport.ts';

/** Registers the `as2` channel type in both directions (section 11, REQ-CH-010). */
export function registerAs2Channel(
  registry: ChannelRegistry,
  options: As2OutboundOptions & As2InboundOptions,
): void {
  registry.registerInbound(createAs2InboundAdapter(options));
  registry.registerOutbound(createAs2OutboundAdapter(options));
}
