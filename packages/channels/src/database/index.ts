import type { ChannelRegistry } from '../registry.ts';
import type { DatabaseAdapterOptions } from './connect.ts';
import { createDatabaseInboundAdapter } from './inbound.ts';
import { createDatabaseOutboundAdapter } from './outbound.ts';

export * from './connect.ts';
export * from './dialect.ts';
export * from './inbound.ts';
export * from './mssql.ts';
export * from './mysql.ts';
export * from './outbound.ts';
export * from './pg.ts';
export * from './settings.ts';
export * from './sql.ts';

/**
 * Registers `database` in both directions (section 11 v1.1, WP-707). `options.destinations` is
 * required (REQ-SEC-012, REQ-CH-013), and TLS is required wherever that policy is enforced
 * (REQ-SEC-004) unless `requireTls` says otherwise.
 */
export function registerDatabaseChannel(
  registry: Pick<ChannelRegistry, 'registerInbound' | 'registerOutbound'>,
  options: DatabaseAdapterOptions,
): void {
  registry.registerInbound(createDatabaseInboundAdapter(options));
  registry.registerOutbound(createDatabaseOutboundAdapter(options));
}
