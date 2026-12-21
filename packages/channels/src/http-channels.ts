import { httpInAdapter } from './http-in/adapter.ts';
import { createHttpOutAdapter, type HttpOutDeps } from './http-out/adapter.ts';
import type { ChannelRegistry } from './registry.ts';

/** Registers `http-in` (in) and `http-out` (out) in a channel registry (WP-405). */
export function registerHttpChannels(
  registry: Pick<ChannelRegistry, 'registerInbound' | 'registerOutbound'>,
  outDeps: HttpOutDeps,
): void {
  registry.registerInbound(httpInAdapter);
  registry.registerOutbound(createHttpOutAdapter(outDeps));
}
