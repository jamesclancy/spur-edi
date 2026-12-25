import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { createChannelRegistry } from '../src/registry.ts';
import { createChannelStateStore } from '../src/state.ts';
import type { ChannelLogger } from '../src/types.ts';
import {
  createFakeInboundAdapter,
  createFakeOutboundAdapter,
  createReferenceSink,
  createStaticSecretStore,
  FakeRemote,
} from '../testing/index.ts';

export const TENANT = '0190a8f0-0000-7000-8000-000000000001';
export const CHANNEL_ID = '0190a8f0-0000-7000-8000-0000000000c1';
export const SECRET_REF = 'channel/fake';
export const PASSWORD = 'hunter2-very-secret-value';

export interface LogLine {
  level: string;
  message: string;
  data?: Record<string, unknown>;
}

export function captureLogger(): ChannelLogger & {
  lines: LogLine[];
  metrics: { name: string; value: number; dimensions?: Record<string, string> }[];
} {
  const lines: LogLine[] = [];
  const metrics: { name: string; value: number; dimensions?: Record<string, string> }[] = [];
  const at =
    (level: string) =>
    (message: string, data?: Record<string, unknown>): void => {
      lines.push({ level, message, ...(data === undefined ? {} : { data }) });
    };
  return {
    lines,
    metrics,
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    metric(name, value, dimensions) {
      metrics.push({ name, value, ...(dimensions === undefined ? {} : { dimensions }) });
    },
  };
}

export function inboundChannel(settings: Record<string, unknown> = {}): CompiledChannel {
  return {
    id: CHANNEL_ID,
    code: 'fake-in',
    name: 'Fake inbound',
    direction: 'in',
    type: 'fake',
    settings: { folder: 'in', ...settings } as CompiledChannel['settings'],
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  };
}

export function outboundChannel(settings: Record<string, unknown> = {}): CompiledChannel {
  return {
    ...inboundChannel(),
    code: 'fake-out',
    direction: 'out',
    settings: { folder: 'out', ...settings },
  };
}

/** Everything a poll test needs, on one test clock. */
export function setup(options: { latencyMs?: number } = {}) {
  const clock = new TestClock('2026-06-01T10:00:00.000Z');
  const remote = new FakeRemote({
    clock,
    password: PASSWORD,
    ...(options.latencyMs === undefined ? {} : { latencyMs: options.latencyMs }),
    delay: async (ms) => clock.advance(ms),
  });
  const settingsRegistry = createChannelSettingsRegistry();
  const registry = createChannelRegistry(settingsRegistry);
  registry.registerInbound(createFakeInboundAdapter(remote));
  registry.registerOutbound(createFakeOutboundAdapter(remote));
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const secrets = createStaticSecretStore({ [SECRET_REF]: { password: PASSWORD } });
  const state = createChannelStateStore(tracking, clock, TENANT);
  const sink = createReferenceSink({ blobs, tracking, clock });
  const logger = captureLogger();
  let run = 0;
  const deps = (overrides: Record<string, unknown> = {}) => ({
    tenantId: TENANT,
    registry,
    secrets,
    state,
    sink,
    clock,
    logger,
    runId: runId(++run),
    ...overrides,
  });
  return {
    clock,
    remote,
    settingsRegistry,
    registry,
    tracking,
    blobs,
    secrets,
    state,
    sink,
    logger,
    deps,
  };
}

/** A UUIDv7-shaped run id. */
export const runId = (n: number): string =>
  `0190a8f0-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;

export const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** The destination policy of local runtimes: off, every address allowed (CR-038). */
export const OFF = { destinations: { enforce: false, allowedNetworks: [] } } as const;
