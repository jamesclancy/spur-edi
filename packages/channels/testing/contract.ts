import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { BlobStore, Clock, CompiledChannel, TrackingStore } from '@spur/ports';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommonInboundSettings } from '../src/common-settings.ts';
import { toChannelError } from '../src/errors.ts';
import { tempName } from '../src/filename.ts';
import { pollChannel } from '../src/poll.ts';
import { type ChannelRegistry, createChannelRegistry } from '../src/registry.ts';
import { createChannelStateStore } from '../src/state.ts';
import { testChannel } from '../src/test-connection.ts';
import type {
  AnyInboundAdapter,
  AnyOutboundAdapter,
  ChannelLogger,
  OutgoingFile,
  Secrets,
} from '../src/types.ts';
import { readAll } from './fake-remote.ts';
import { createReferenceSink, createStaticSecretStore } from './reference-sink.ts';

const TENANT = '0190a8f0-0000-7000-8000-000000000001';
const CHANNEL_ID = '0190a8f0-0000-7000-8000-0000000000c1';
const ARTIFACT_ID = '0190a8f0-0000-7000-8000-0000000000a1';
const SECRET_REF = 'channel/contract';

/** Every byte value twice, so encoding or line-ending changes show up. */
export const CONTRACT_BYTES = Uint8Array.from({ length: 512 }, (_, i) => i % 256);

const silent: ChannelLogger = { info() {}, warn() {}, error() {} };

/** What an inbound adapter's test gives the inbound contract suite. */
export interface InboundChannelHarness {
  adapter: AnyInboundAdapter;
  /** Settings for a reachable channel; the suite overrides the common inbound fields. */
  settings: Record<string, unknown>;
  secrets: Secrets;
  /** Secrets the remote refuses; the refused-credentials test is skipped without it (no auth). */
  wrongSecrets?: Secrets;
  /** Settings for a host that does not answer; the typed-failure test is skipped without it. */
  unreachableSettings?: Record<string, unknown>;
  /** Folder for `postAction: move`, as the settings spell it. */
  moveTo: string;
  /** False when the type has no `move` post-action (`pop3`, `ses-in`); that test is skipped. */
  supportsMove?: boolean;
  /** Drives the remote outside the adapter. Names are relative to the polled folder. */
  remote: {
    put(name: string, bytes: Uint8Array): Promise<void>;
    append(name: string, bytes: Uint8Array): Promise<void>;
    names(): Promise<string[]>;
    movedNames(): Promise<string[]>;
  };
  tracking: TrackingStore;
  blobs: BlobStore;
  clock: Clock;
  close?(): Promise<void>;
}

/** What an outbound adapter's test gives the outbound contract suite. */
export interface OutboundChannelHarness {
  adapter: AnyOutboundAdapter;
  settings: Record<string, unknown>;
  secrets: Secrets;
  /** Secrets the remote refuses; the refused-credentials test is skipped without it (no auth). */
  wrongSecrets?: Secrets;
  unreachableSettings?: Record<string, unknown>;
  /**
   * False when the protocol cannot see whether a final name already exists (`http-out` posts
   * to a URL), so the repeat-skip check of REQ-ENG-006 ("where the protocol allows") is
   * skipped. Default true.
   */
  checksExisting?: boolean;
  /** Drives the remote outside the adapter. Names are relative to the target folder. */
  remote: {
    put(name: string, bytes: Uint8Array): Promise<void>;
    read(name: string): Promise<Uint8Array | undefined>;
    names(): Promise<string[]>;
    /**
     * Writes and renames the adapter made, in order, as `write:<name>` and
     * `rename:<from>-><to>`. Optional: twins that cannot observe them skip that check.
     */
    operations?(): Promise<string[]>;
    /**
     * Connections opened so far, or requests made where the client hides its connections (`s3`).
     * Optional: twins that cannot count them skip that check.
     */
    connections?(): Promise<number>;
  };
  clock: Clock;
  close?(): Promise<void>;
}

function channelOf(
  type: string,
  direction: 'in' | 'out',
  settings: Record<string, unknown>,
): CompiledChannel {
  return {
    id: CHANNEL_ID,
    code: 'contract',
    name: 'Contract channel',
    direction,
    type,
    settings: settings as CompiledChannel['settings'],
    secretRef: SECRET_REF,
    timezone: 'UTC',
    archive: false,
  };
}

function registryWith(adapter: AnyInboundAdapter | AnyOutboundAdapter, direction: 'in' | 'out') {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  if (direction === 'in') registry.registerInbound(adapter as AnyInboundAdapter);
  else registry.registerOutbound(adapter as AnyOutboundAdapter);
  return registry;
}

/** Shared suite every inbound adapter runs against its twin (WP-401, WP-402 to WP-407). */
export function describeInboundChannel(
  name: string,
  make: () => Promise<InboundChannelHarness>,
): void {
  describe(`inbound channel contract: ${name}`, () => {
    let h: InboundChannelHarness;
    let registry: ChannelRegistry;
    let run = 0;

    beforeEach(async () => {
      h = await make();
      registry = registryWith(h.adapter, 'in');
    });
    afterEach(async () => {
      await h.close?.();
    });

    const secretsFor = (secrets: Secrets) => createStaticSecretStore({ [SECRET_REF]: secrets });

    const poll = async (common: Partial<CommonInboundSettings>) => {
      const sink = createReferenceSink({ blobs: h.blobs, tracking: h.tracking, clock: h.clock });
      const channel = channelOf(h.adapter.type, 'in', { ...h.settings, ...common });
      const result = await pollChannel(channel, {
        tenantId: TENANT,
        registry,
        secrets: secretsFor(h.secrets),
        state: createChannelStateStore(h.tracking, h.clock, TENANT),
        sink,
        clock: h.clock,
        logger: silent,
        runId: `0190a8f0-0000-7000-8000-${(++run).toString(16).padStart(12, '0')}`,
      });
      return { result, sink };
    };

    const stored = async (key: string) => readAll(await h.blobs.get(key));

    it('REQ-CH-005 test connection succeeds against the twin', async () => {
      const result = await testChannel(channelOf(h.adapter.type, 'in', h.settings), {
        registry,
        secrets: secretsFor(h.secrets),
        clock: h.clock,
      });
      expect(result).toMatchObject({ ok: true, errorCode: null });
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it('REQ-CH-005 test connection with refused credentials returns CHANNEL_AUTH', async (ctx) => {
      if (h.wrongSecrets === undefined) ctx.skip();
      const wrong = h.wrongSecrets ?? {};
      const result = await testChannel(channelOf(h.adapter.type, 'in', h.settings), {
        registry,
        secrets: secretsFor(wrong),
        clock: h.clock,
      });
      expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
      for (const value of Object.values(wrong)) {
        expect(result.message ?? '').not.toContain(value);
      }
    });

    it('REQ-CH-005 test connection to an unreachable host returns CHANNEL_UNREACHABLE', async (ctx) => {
      if (h.unreachableSettings === undefined) ctx.skip();
      const result = await testChannel(
        channelOf(h.adapter.type, 'in', h.unreachableSettings ?? {}),
        { registry, secrets: secretsFor(h.secrets), clock: h.clock, timeoutMs: 10_000 },
      );
      expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
    });

    it('REQ-CH-002 lists, downloads and stores byte-exact content', async () => {
      await h.remote.put('order-1.edi', CONTRACT_BYTES);
      const { result, sink } = await poll({ minAgeSeconds: 0, postAction: 'delete' });
      expect(result).toMatchObject({ status: 'ran', received: 1, failed: 0 });
      const [record] = sink.received;
      expect(record?.filename).toBe('order-1.edi');
      expect(await stored(record?.blobKey ?? '')).toEqual(CONTRACT_BYTES);
    });

    it('REQ-CH-002 post-action delete removes the file after the store', async () => {
      await h.remote.put('delete-me.edi', CONTRACT_BYTES);
      await poll({ minAgeSeconds: 0, postAction: 'delete' });
      expect(await h.remote.names()).not.toContain('delete-me.edi');
    });

    it('REQ-CH-002 post-action move moves the file after the store', async (ctx) => {
      if (h.supportsMove === false) ctx.skip();
      await h.remote.put('move-me.edi', CONTRACT_BYTES);
      const { result } = await poll({ minAgeSeconds: 0, postAction: 'move', moveTo: h.moveTo });
      expect(result.received).toBe(1);
      expect(await h.remote.names()).not.toContain('move-me.edi');
      expect(await h.remote.movedNames()).toContain('move-me.edi');
    });

    it('REQ-CH-002 post-action leave keeps the file and does not receive it again', async () => {
      await h.remote.put('leave-me.edi', CONTRACT_BYTES);
      const first = await poll({ minAgeSeconds: 0, postAction: 'leave' });
      expect(first.result.received).toBe(1);
      expect(await h.remote.names()).toContain('leave-me.edi');
      const second = await poll({ minAgeSeconds: 0, postAction: 'leave' });
      expect(second.result).toMatchObject({ received: 0, skipped: { remembered: 1 } });
    });

    it('REQ-CH-002 a file being written is skipped, then picked up once stable', async () => {
      const settings = { minAgeSeconds: 3600, postAction: 'delete' } as const;
      await h.remote.put('growing.edi', CONTRACT_BYTES.subarray(0, 100));
      const first = await poll(settings);
      expect(first.result).toMatchObject({ received: 0, skipped: { unstable: 1 } });
      await h.remote.append('growing.edi', CONTRACT_BYTES.subarray(100));
      const second = await poll(settings);
      expect(second.result).toMatchObject({ received: 0, skipped: { unstable: 1 } });
      const third = await poll(settings);
      expect(third.result).toMatchObject({ received: 1, failed: 0 });
      expect(await stored(third.sink.received[0]?.blobKey ?? '')).toEqual(CONTRACT_BYTES);
    });
  });
}

function outgoing(filename: string, bytes: Uint8Array): OutgoingFile {
  return {
    artifactId: ARTIFACT_ID,
    filename,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([Buffer.from(bytes)]),
  };
}

/** What `AbortSignal.timeout` aborts with, as in the deliver stage. */
const abortByTimeout = (controller: AbortController): void =>
  controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));

/** A file whose stream gives half its bytes, aborts the send shortly after, and then stalls. */
export function stallingFile(
  filename: string,
  bytes: Uint8Array,
  controller: AbortController,
): { file: OutgoingFile; abortedAt: () => number } {
  let abortedAt = Number.NaN;
  let started = false;
  const open = async () =>
    new Readable({
      read() {
        if (started) return;
        started = true;
        this.push(Buffer.from(bytes.subarray(0, bytes.length / 2)));
        setTimeout(() => {
          abortedAt = performance.now();
          abortByTimeout(controller);
        }, 50);
      },
    });
  return { file: { ...outgoing(filename, bytes), open }, abortedAt: () => abortedAt };
}

/** Shared suite every outbound adapter runs against its twin (REQ-CH-001, REQ-ENG-006). */
export function describeOutboundChannel(
  name: string,
  make: () => Promise<OutboundChannelHarness>,
): void {
  describe(`outbound channel contract: ${name}`, () => {
    let h: OutboundChannelHarness;
    let registry: ChannelRegistry;

    beforeEach(async () => {
      h = await make();
      registry = registryWith(h.adapter, 'out');
    });
    afterEach(async () => {
      await h.close?.();
    });

    const secretsFor = (secrets: Secrets) => createStaticSecretStore({ [SECRET_REF]: secrets });

    const send = async (file: OutgoingFile, signal = new AbortController().signal) => {
      const channel = channelOf(h.adapter.type, 'out', h.settings);
      const settings = registry.parseSettings(channel.type, 'out', channel.settings);
      return h.adapter.send(
        {
          tenantId: TENANT,
          channel,
          runId: '0190a8f0-0000-7000-8000-0000000000f0',
          clock: h.clock,
          logger: silent,
          signal,
        },
        file,
        settings,
        h.secrets,
      );
    };

    it('REQ-CH-005 test connection succeeds against the twin', async () => {
      const result = await testChannel(channelOf(h.adapter.type, 'out', h.settings), {
        registry,
        secrets: secretsFor(h.secrets),
        clock: h.clock,
      });
      expect(result).toMatchObject({ ok: true, errorCode: null });
    });

    it('REQ-CH-005 test connection with refused credentials returns CHANNEL_AUTH', async (ctx) => {
      if (h.wrongSecrets === undefined) ctx.skip();
      const result = await testChannel(channelOf(h.adapter.type, 'out', h.settings), {
        registry,
        secrets: secretsFor(h.wrongSecrets ?? {}),
        clock: h.clock,
      });
      expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
    });

    it('REQ-CH-005 test connection to an unreachable host returns CHANNEL_UNREACHABLE', async (ctx) => {
      if (h.unreachableSettings === undefined) ctx.skip();
      const result = await testChannel(
        channelOf(h.adapter.type, 'out', h.unreachableSettings ?? {}),
        { registry, secrets: secretsFor(h.secrets), clock: h.clock, timeoutMs: 10_000 },
      );
      expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
    });

    it('REQ-CH-001 send writes the exact bytes under the final name', async () => {
      const receipt = await send(outgoing('INVOIC_1.edi', CONTRACT_BYTES));
      expect(receipt).toMatchObject({ remoteName: 'INVOIC_1.edi', bytes: CONTRACT_BYTES.length });
      expect(receipt.alreadyPresent ?? false).toBe(false);
      expect(await h.remote.read('INVOIC_1.edi')).toEqual(CONTRACT_BYTES);
      expect(await h.remote.names()).not.toContain(tempName('INVOIC_1.edi'));
    });

    it('REQ-ENG-006 uploads to a temporary name and renames where the adapter supports it', async (ctx) => {
      if (!h.adapter.supportsRename || h.remote.operations === undefined) ctx.skip();
      await send(outgoing('DESADV_1.edi', CONTRACT_BYTES));
      const ops = (await h.remote.operations?.()) ?? [];
      const temporary = tempName('DESADV_1.edi');
      expect(ops).toContain(`write:${temporary}`);
      expect(ops).toContain(`rename:${temporary}->DESADV_1.edi`);
      expect(ops).not.toContain('write:DESADV_1.edi');
      expect(ops.indexOf(`write:${temporary}`)).toBeLessThan(
        ops.indexOf(`rename:${temporary}->DESADV_1.edi`),
      );
    });

    it('REQ-ENG-006 a repeat send to an existing final name of the same size is skipped', async (ctx) => {
      if (h.checksExisting === false) ctx.skip();
      const original = CONTRACT_BYTES.map((b) => 255 - b);
      await h.remote.put('ORDRSP_1.edi', original);
      const file = outgoing('ORDRSP_1.edi', CONTRACT_BYTES);
      const receipt = await send({ ...file, mayHaveSent: true });
      expect(receipt.alreadyPresent).toBe(true);
      expect(await h.remote.read('ORDRSP_1.edi')).toEqual(original);
    });

    it('REQ-ENG-006 Q-267 a first send replaces another file of the same name and size', async (ctx) => {
      if (h.checksExisting === false) ctx.skip();
      await h.remote.put(
        'ORDRSP_2.edi',
        CONTRACT_BYTES.map((b) => 255 - b),
      );
      const receipt = await send(outgoing('ORDRSP_2.edi', CONTRACT_BYTES));
      expect(receipt.alreadyPresent ?? false).toBe(false);
      expect(await h.remote.read('ORDRSP_2.edi')).toEqual(CONTRACT_BYTES);
    });

    it('REQ-ENG-003 REQ-ENG-006 an abort part way stops the send, and the next send succeeds', async () => {
      const controller = new AbortController();
      const { file, abortedAt } = stallingFile('RECADV_1.edi', CONTRACT_BYTES, controller);
      const error = await send(file, controller.signal).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(performance.now() - abortedAt()).toBeLessThan(1_000);
      expect(error).toBeDefined();
      expect(toChannelError(error).code).toBe('CHANNEL_UNREACHABLE');
      const after = await h.remote.operations?.();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await h.remote.operations?.()).toEqual(after);
      expect(await h.remote.names()).not.toContain('RECADV_1.edi');

      const receipt = await send(outgoing('RECADV_1.edi', CONTRACT_BYTES));
      expect(receipt.alreadyPresent ?? false).toBe(false);
      expect(await h.remote.read('RECADV_1.edi')).toEqual(CONTRACT_BYTES);
    });

    it('REQ-ENG-003 a signal that has already aborted opens no connection and no file', async () => {
      const controller = new AbortController();
      abortByTimeout(controller);
      const connections = await h.remote.connections?.();
      const operations = await h.remote.operations?.();
      let opened = 0;
      const base = outgoing('RECADV_2.edi', CONTRACT_BYTES);
      const open = () => {
        opened++;
        return base.open();
      };
      const error = await send({ ...base, open }, controller.signal).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeDefined();
      expect(toChannelError(error).code).toBe('CHANNEL_UNREACHABLE');
      expect(opened).toBe(0);
      expect(await h.remote.connections?.()).toBe(connections);
      expect(await h.remote.operations?.()).toEqual(operations);
      expect(await h.remote.names()).not.toContain('RECADV_2.edi');
    });
  });
}
