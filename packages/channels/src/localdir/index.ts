import type { ChannelRegistry } from '../registry.ts';
import {
  createLocaldirInboundAdapter,
  createLocaldirOutboundAdapter,
  type LocaldirAdapterOptions,
} from './adapter.ts';

export * from './adapter.ts';
export * from './settings.ts';
export * from './watch.ts';

/** Registers the `localdir` channel type in both directions (development only, section 11). */
export function registerLocaldirChannel(
  registry: ChannelRegistry,
  options: LocaldirAdapterOptions = {},
): void {
  registry.registerInbound(createLocaldirInboundAdapter(options));
  registry.registerOutbound(createLocaldirOutboundAdapter(options));
}
