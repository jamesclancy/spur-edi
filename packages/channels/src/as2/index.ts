import type { ChannelRegistry } from '../registry.ts';
import { type As2InboundOptions, createAs2InboundAdapter } from './inbound.ts';
import { type As2OutboundOptions, createAs2OutboundAdapter } from './outbound.ts';
import { type As2Unavailable, unavailableAs2Adapters } from './unavailable.ts';

export * from './inbound.ts';
export * from './local-stub.ts';
export * from './mdn.ts';
export * from './outbound.ts';
export * from './settings.ts';
export type * from './transport.ts';
export * from './unavailable.ts';

/**
 * Registers the `as2` channel type in both directions (section 11, REQ-CH-010). With
 * `{ unavailable }` (WP-844: no Transfer Family server), both directions refuse with the reason.
 */
export function registerAs2Channel(
  registry: ChannelRegistry,
  options: (As2OutboundOptions & As2InboundOptions) | As2Unavailable,
): void {
  if ('unavailable' in options) {
    const { inbound, outbound } = unavailableAs2Adapters(options.unavailable);
    registry.registerInbound(inbound);
    registry.registerOutbound(outbound);
    return;
  }
  registry.registerInbound(createAs2InboundAdapter(options));
  registry.registerOutbound(createAs2OutboundAdapter(options));
}
