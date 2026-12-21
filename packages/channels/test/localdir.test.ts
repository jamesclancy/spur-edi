import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLocaldirInboundAdapter,
  createLocaldirOutboundAdapter,
  type FolderWatchFn,
  localdirInboundSettingsSchema,
  localdirOutboundSettingsSchema,
  registerLocaldirChannel,
  toLocaldirFailure,
  watchLocaldir,
} from '../src/localdir/index.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { testChannel } from '../src/test-connection.ts';
import type { OutgoingFile } from '../src/types.ts';
import {
  CONTRACT_BYTES,
  createReferenceSink,
  createStaticSecretStore,
  describeInboundChannel,
  describeOutboundChannel,
  readAll,
} from '../testing/index.ts';
import { CHANNEL_ID, captureLogger, TENANT } from './helpers.ts';

const folders: string[] = [];
function tempFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'spur-localdir-'));
  folders.push(folder);
  return folder;
}
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** File times are real; the clock sits a minute ahead so that minAgeSeconds 0 sees them as old. */
const nearNow = () => new TestClock(new Date(Date.now() + 60_000));

const names = async (folder: string): Promise<string[]> => {
  try {
    return (await readdir(folder, { withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
};

// WP-402 AC5: poll path and outbound pass the shared contract suites. localdir has no
// credentials, so the refused-credentials tests are skipped.
describeInboundChannel('localdir', async () => {
  const folder = tempFolder();
  const clock = nearNow();
  return {
    adapter: createLocaldirInboundAdapter(),
    settings: { folder },
    secrets: {},
    unreachableSettings: { folder: join(folder, 'missing') },
    moveTo: 'done',
    remote: {
      put: (name, bytes) => writeFile(join(folder, name), bytes),
      append: (name, bytes) => appendFile(join(folder, name), bytes),
      names: () => names(folder),
      movedNames: () => names(join(folder, 'done')),
    },
    tracking: createMemoryTrackingStore({ clock }),
    blobs: new MemoryBlobStore({ clock }),
    clock,
  };
});

describeOutboundChannel('localdir', async () => {
  const folder = tempFolder();
  const ops: string[] = [];
  const adapter = createLocaldirOutboundAdapter({
    fs: {
      rename: async (from, to) => {
        ops.push(`write:${from.slice(folder.length + 1)}`);
        await rename(from, to);
        ops.push(`rename:${from.slice(folder.length + 1)}->${to.slice(folder.length + 1)}`);
      },
    },
  });
  return {
    adapter,
    settings: { folder },
    secrets: {},
    unreachableSettings: { folder: join(folder, 'missing') },
    remote: {
      put: (name, bytes) => writeFile(join(folder, name), bytes),
      read: async (name) => {
        try {
          return new Uint8Array(await readFile(join(folder, name)));
        } catch {
          return undefined;
        }
      },
      names: () => names(folder),
      operations: async () => ops,
    },
    clock: nearNow(),
  };
});

function outgoing(filename: string, bytes: Uint8Array): OutgoingFile {
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a1',
    filename,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([Buffer.from(bytes)]),
  };
}

function channelOf(direction: 'in' | 'out', settings: Record<string, unknown>): CompiledChannel {
  return {
    id: CHANNEL_ID,
    code: 'dev',
    name: 'Dev folder',
    direction,
    type: 'localdir',
    settings: settings as CompiledChannel['settings'],
    timezone: 'UTC',
    archive: false,
  };
}

describe('localdir outbound (WP-402 AC5)', () => {
  it('REQ-ENG-006 writes the full bytes to a temporary name in the same folder, then renames', async () => {
    const folder = tempFolder();
    const renames: { from: string; to: string; bytes: Uint8Array; finalExisted: boolean }[] = [];
    const adapter = createLocaldirOutboundAdapter({
      fs: {
        rename: async (from, to) => {
          renames.push({
            from,
            to,
            bytes: new Uint8Array(await readFile(from)),
            finalExisted: (await names(folder)).includes('INVOIC_1.edi'),
          });
          await rename(from, to);
        },
      },
    });
    const clock = nearNow();
    const receipt = await adapter.send(
      {
        tenantId: TENANT,
        channel: channelOf('out', { folder }),
        runId: 'run',
        clock,
        logger: captureLogger(),
        signal: new AbortController().signal,
      },
      outgoing('INVOIC_1.edi', CONTRACT_BYTES),
      localdirOutboundSettingsSchema.parse({ folder }),
      {},
    );
    expect(receipt).toMatchObject({ remoteName: 'INVOIC_1.edi', bytes: CONTRACT_BYTES.length });
    expect(renames).toEqual([
      {
        from: join(folder, '.INVOIC_1.edi.spur-tmp'),
        to: join(folder, 'INVOIC_1.edi'),
        bytes: CONTRACT_BYTES,
        finalExisted: false,
      },
    ]);
    expect(await names(folder)).toEqual(['INVOIC_1.edi']);
  });

  it('REQ-ENG-006 a failed write removes the temporary file', async () => {
    const folder = tempFolder();
    const adapter = createLocaldirOutboundAdapter({
      fs: {
        rename: async () => {
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        },
      },
    });
    await expect(
      adapter.send(
        {
          tenantId: TENANT,
          channel: channelOf('out', { folder }),
          runId: 'run',
          clock: nearNow(),
          logger: captureLogger(),
          signal: new AbortController().signal,
        },
        outgoing('INVOIC_1.edi', CONTRACT_BYTES),
        localdirOutboundSettingsSchema.parse({ folder }),
        {},
      ),
    ).rejects.toBeDefined();
    expect(await readdir(folder)).toEqual([]);
  });

  it.each(['../escape.edi', 'sub/file.edi', '.hidden.edi'])(
    'REQ-CH-001 an outbound filename %s that is not a plain name is CONFIG_INVALID',
    async (filename) => {
      const folder = tempFolder();
      const adapter = createLocaldirOutboundAdapter();
      await expect(
        adapter.send(
          {
            tenantId: TENANT,
            channel: channelOf('out', { folder }),
            runId: 'run',
            clock: nearNow(),
            logger: captureLogger(),
            signal: new AbortController().signal,
          },
          outgoing(filename, CONTRACT_BYTES),
          { folder },
          {},
        ),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    },
  );
});

describe('localdir test connection (WP-402 AC7)', () => {
  const run = async (direction: 'in' | 'out', settings: Record<string, unknown>) => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerLocaldirChannel(registry);
    return testChannel(channelOf(direction, settings), {
      registry,
      secrets: createStaticSecretStore(),
      clock: nearNow(),
    });
  };

  it.each(['in', 'out'] as const)(
    'REQ-CH-005 a missing folder returns CHANNEL_UNREACHABLE (%s)',
    async (direction) => {
      const result = await run(direction, { folder: join(tempFolder(), 'missing') });
      expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
    },
  );

  it.each(['in', 'out'] as const)(
    'REQ-CH-005 a relative folder returns CONFIG_INVALID (%s)',
    async (direction) => {
      const result = await run(direction, { folder: 'relative/path' });
      expect(result).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
    },
  );

  it('REQ-CH-005 a file instead of a folder returns CONFIG_INVALID', async () => {
    const file = join(tempFolder(), 'file.txt');
    await writeFile(file, 'x');
    expect(await run('out', { folder: file })).toMatchObject({ errorCode: 'CONFIG_INVALID' });
  });

  it('REQ-CH-005 refused permissions map to CHANNEL_AUTH and other errors pass through', () => {
    const auth = toLocaldirFailure(Object.assign(new Error('x'), { code: 'EACCES' }));
    expect(auth).toMatchObject({ kind: 'auth' });
    const other = new Error('other');
    expect(toLocaldirFailure(other)).toBe(other);
  });

  it.skipIf(process.getuid?.() === 0)(
    'REQ-CH-005 a folder without write permission fails an outbound test with CHANNEL_AUTH',
    async () => {
      const folder = tempFolder();
      chmodSync(folder, 0o500);
      try {
        expect(await run('out', { folder })).toMatchObject({ errorCode: 'CHANNEL_AUTH' });
        expect(await run('in', { folder })).toMatchObject({ ok: true });
      } finally {
        chmodSync(folder, 0o700);
      }
    },
  );

  it('REQ-CH-005 the registry registers localdir in both directions with no secrets', () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerLocaldirChannel(registry);
    expect(registry.types()).toEqual([{ type: 'localdir', directions: ['in', 'out'] }]);
    expect(registry.secretFields('localdir')).toEqual([]);
    expect(localdirInboundSettingsSchema.safeParse({ folder: '/x\0y' }).success).toBe(false);
  });
});

describe('localdir moveTo validation (WP-402 review)', () => {
  const move = (folder: string, moveTo: string) =>
    localdirInboundSettingsSchema.safeParse({ folder, postAction: 'move', moveTo });

  it.each(['.', './', '/data/in', '/data/in/', 'sub/..', '../in'])(
    'REQ-CH-002 moveTo that resolves to the inbound folder is refused (%s)',
    (moveTo) => {
      const result = move('/data/in', moveTo);
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((i) => i.path.join('.'))).toContain('moveTo');
    },
  );

  it('REQ-CH-002 moveTo with a NUL character is refused', () => {
    expect(move('/data/in', 'do\0ne').success).toBe(false);
  });

  it.each(['done', '/data/archive', '../archive'])(
    'REQ-CH-002 moveTo outside the inbound folder is accepted (%s)',
    (moveTo) => {
      expect(move('/data/in', moveTo).success).toBe(true);
    },
  );

  it('REQ-CH-002 a test with moveTo equal to the folder is CONFIG_INVALID and leaves the file', async () => {
    const folder = tempFolder();
    await writeFile(join(folder, 'a.edi'), CONTRACT_BYTES);
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerLocaldirChannel(registry);
    const result = await testChannel(channelOf('in', { folder, postAction: 'move', moveTo: '.' }), {
      registry,
      secrets: createStaticSecretStore(),
      clock: nearNow(),
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
    expect(await readdir(folder)).toEqual(['a.edi']);
  });
});

describe('localdir inbound, event path (WP-402 AC4)', () => {
  const watchers: { close(): void }[] = [];
  afterEach(() => {
    for (const w of watchers.splice(0)) w.close();
  });

  const start = (
    settings: Record<string, unknown>,
    options: { watch?: FolderWatchFn; rescanMs?: number } = {},
  ) => {
    const clock = nearNow();
    const blobs = new MemoryBlobStore({ clock });
    const sink = createReferenceSink({
      blobs,
      tracking: createMemoryTrackingStore({ clock }),
      clock,
    });
    const logger = captureLogger();
    let run = 0;
    const watcher = watchLocaldir({
      tenantId: TENANT,
      channel: channelOf('in', settings),
      sink,
      clock,
      logger,
      newRunId: () => `0190a8f0-0000-7000-8000-${(++run).toString(16).padStart(12, '0')}`,
      // Ten times the 25 ms append gap, so a stalled runner does not receive a partial file.
      stableMs: 250,
      rescanMs: options.rescanMs ?? 60_000,
      ...(options.watch === undefined ? {} : { watch: options.watch }),
    });
    watchers.push(watcher);
    return { sink, blobs, logger, watcher };
  };

  it('REQ-CH-002 event path: a file written into the folder is received once, after it stops growing', async () => {
    const folder = tempFolder();
    const { sink, blobs } = start({ folder, postAction: 'delete' });
    const path = join(folder, 'ORDERS_1.edi');
    await writeFile(path, CONTRACT_BYTES.subarray(0, 100));
    for (let i = 100; i < CONTRACT_BYTES.length; i += 100) {
      await new Promise((r) => setTimeout(r, 25));
      await appendFile(path, CONTRACT_BYTES.subarray(i, i + 100));
    }
    await vi.waitFor(() => expect(sink.received).toHaveLength(1), { timeout: 5_000 });
    expect(sink.received[0]?.filename).toBe('ORDERS_1.edi');
    expect(await readAll(await blobs.get(sink.received[0]?.blobKey ?? ''))).toEqual(CONTRACT_BYTES);
    await vi.waitFor(async () => expect(await names(folder)).toEqual([]));
    await new Promise((r) => setTimeout(r, 200));
    expect(sink.received).toHaveLength(1);
  });

  it('REQ-CH-002 event path: a rescan after a missed watch event still receives the file', async () => {
    const folder = tempFolder();
    const silentWatch: FolderWatchFn = () => ({ close() {} });
    const { sink } = start(
      { folder, postAction: 'move', moveTo: 'done' },
      { watch: silentWatch, rescanMs: 30 },
    );
    await writeFile(join(folder, 'DESADV_1.edi'), CONTRACT_BYTES);
    await vi.waitFor(() => expect(sink.received).toHaveLength(1), { timeout: 5_000 });
    await vi.waitFor(async () =>
      expect(await names(join(folder, 'done'))).toEqual(['DESADV_1.edi']),
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(sink.received).toHaveLength(1);
  });

  it('REQ-CH-002 event path: leave receives once; temp uploads and filtered names are ignored', async () => {
    const folder = tempFolder();
    const silentWatch: FolderWatchFn = () => ({ close() {} });
    await writeFile(join(folder, 'keep.edi'), CONTRACT_BYTES);
    await writeFile(join(folder, '.keep2.edi.spur-tmp'), CONTRACT_BYTES);
    await writeFile(join(folder, 'notes.txt'), 'x');
    const { sink, watcher } = start(
      { folder, include: { kind: 'glob', pattern: '*.edi' } },
      { watch: silentWatch, rescanMs: 20 },
    );
    await vi.waitFor(() => expect(sink.received).toHaveLength(1), { timeout: 5_000 });
    await watcher.rescan();
    await new Promise((r) => setTimeout(r, 200));
    expect(sink.received.map((r) => r.filename)).toEqual(['keep.edi']);
    expect(await names(folder)).toEqual(['.keep2.edi.spur-tmp', 'keep.edi', 'notes.txt']);
  });

  it('REQ-CH-002 event path: a failed receive is logged and retried by a later look', async () => {
    const folder = tempFolder();
    const silentWatch: FolderWatchFn = () => ({ close() {} });
    const { sink, logger } = start(
      { folder, postAction: 'delete' },
      { watch: silentWatch, rescanMs: 20 },
    );
    sink.failNext = new Error('store failed');
    await writeFile(join(folder, 'retry.edi'), CONTRACT_BYTES);
    await vi.waitFor(() => expect(sink.received).toHaveLength(1), { timeout: 5_000 });
    expect(logger.lines.some((l) => l.message === 'channel.watch.receive_failed')).toBe(true);
  });

  it('REQ-CH-002 event path: a missing folder is logged, not thrown; a bad channel is CONFIG_INVALID', async () => {
    const folder = join(tempFolder(), 'missing');
    await mkdir(join(folder, '..'), { recursive: true });
    const { logger } = start({ folder });
    await vi.waitFor(() =>
      expect(logger.lines).toContainEqual(
        expect.objectContaining({
          message: 'channel.watch.failed',
          data: expect.objectContaining({ errorCode: 'CHANNEL_UNREACHABLE' }),
        }),
      ),
    );
    const clock = nearNow();
    expect(() =>
      watchLocaldir({
        tenantId: TENANT,
        channel: channelOf('out', { folder }),
        sink: createReferenceSink({
          blobs: new MemoryBlobStore({ clock }),
          tracking: createMemoryTrackingStore({ clock }),
          clock,
        }),
        clock,
        logger,
      }),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
});
