import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { pollChannel } from '../src/poll.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { createChannelStateStore } from '../src/state.ts';
import { testChannel } from '../src/test-connection.ts';
import type { AnyInboundAdapter, Secrets } from '../src/types.ts';
import { createReferenceSink, createStaticSecretStore, readAll } from '../testing/index.ts';
import { CHANNEL_ID, captureLogger, runId, SECRET_REF, TENANT } from './helpers.ts';

/** Polls one mail inbound adapter with the reference sink; everything on one clock. */
export function mailPollHarness(adapter: AnyInboundAdapter, secrets: Secrets, now?: Date) {
  const clock = new TestClock(now ?? new Date(Date.now() + 5_000));
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registry.registerInbound(adapter);
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const sink = createReferenceSink({ blobs, tracking, clock });
  const logger = captureLogger();
  const state = createChannelStateStore(tracking, clock, TENANT);
  const store = createStaticSecretStore({ [SECRET_REF]: secrets });
  let run = 0;
  const channel = (settings: Record<string, unknown>): CompiledChannel => ({
    id: CHANNEL_ID,
    code: 'mail-in',
    name: 'Mail inbound',
    direction: 'in',
    type: adapter.type,
    settings: settings as CompiledChannel['settings'],
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  });
  return {
    clock,
    sink,
    logger,
    state,
    poll: (settings: Record<string, unknown>) =>
      pollChannel(channel(settings), {
        tenantId: TENANT,
        registry,
        secrets: store,
        state,
        sink,
        clock,
        logger,
        runId: runId(++run),
      }),
    test: (settings: Record<string, unknown>, override?: Secrets) =>
      testChannel(channel(settings), {
        registry,
        secrets:
          override === undefined ? store : createStaticSecretStore({ [SECRET_REF]: override }),
        clock,
        logger,
        timeoutMs: 10_000,
      }),
    /** Received files as name and bytes, in order. */
    received: async () =>
      Promise.all(
        sink.received.map(async (r) => ({
          name: r.filename,
          bytes: await readAll(await blobs.get(r.blobKey)),
        })),
      ),
  };
}

/** Everything logged or thrown, as one string, for the REQ-CON-008 checks. */
export function serialized(...values: unknown[]): string {
  return JSON.stringify(values, (_, v) =>
    v instanceof Error ? { ...v, name: v.name, message: v.message } : v,
  );
}
