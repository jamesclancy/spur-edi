import type { ChannelRegistry } from '../registry.ts';
import {
  createS3InboundAdapter,
  createS3OutboundAdapter,
  type S3AdapterOptions,
} from './adapter.ts';

export * from './adapter.ts';
export type * from './client.ts';
export * from './event.ts';
export * from './settings.ts';

/** Registers the `s3` channel type in both directions. */
export function registerS3Channel(registry: ChannelRegistry, options: S3AdapterOptions): void {
  registry.registerInbound(createS3InboundAdapter(options));
  registry.registerOutbound(createS3OutboundAdapter(options));
}
