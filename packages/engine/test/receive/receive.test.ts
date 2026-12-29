// The receive sink: store first, artifact, duplicates, archive, size cap.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FolderBlobStore, MemorySecretStore } from '@spur/adapters-local';
import {
  createChannelRegistry,
  createChannelStateStore,
  type PollDeps,
  pollChannel,
} from '@spur/channels';
import { createFakeInboundAdapter, FakeRemote } from '@spur/channels/testing';
import { createChannelSettingsRegistry, SpurError } from '@spur/domain';
import type { Artifact } from '@spur/ports';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createReceiveSink, DEFAULT_MAX_FILE_BYTES, maxFileBytesFrom } from '../../src/index.ts';
import { sha256Hex } from '../../src/receive/objects.ts';
import { crashAfter, events, RUN, readObject, TENANT } from '../framework/support.ts';
import { artifact, CHANNEL, configure, documentsOf, leg, ROUTE } from '../parse/support.ts';
import {
  channel,
  drainProcess,
  incoming,
  processHandler,
  type ReceiveWorld,
  receive,
  receiveWorld,
  run,
  SMALL,
  THREE_CHUNKS,
} from './support.ts';

const CHOSEN = '01900000-0000-7000-8000-0000000000aa';
const DAY = 86_400;

let world: ReceiveWorld;
beforeEach(async () => {
  world = await receiveWorld();
});

describe('store first', () => {
  it('REQ-ENG-010 REQ-TRK-001 a received file is one object, one queued artifact and one job', async () => {
    const { artifact: file, duplicate } = await receive(world, incoming(SMALL, 'a#1.edi'));
    expect(duplicate).toBe(false);
    expect(file).toMatchObject({
      kind: 'file',
      direction: 'in',
      stage: 'received',
      status: 'queued',
      runId: RUN,
      filename: 'a#1.edi',
      channelId: CHANNEL,
      routeId: ROUTE,
      blob: { key: `t/${TENANT}/in/2026/12/23/${file.id}` },
    });
    expect(file.editype).toBeUndefined();
    expect(world.puts).toEqual([file.blob?.key]);
    expect(world.metrics).toContainEqual(
      expect.objectContaining({ FilesReceived: 1, ChannelType: 'fake' }),
    );
    expect(JSON.stringify(world.lines)).not.toContain('UNB');
  });

  it('REQ-ENG-011 the editype is set when the leg fixes it', async () => {
    await configure(world, { legs: [leg({ editype: 'edifact' })] });
    const { artifact: file } = await receive(world, incoming(SMALL));
    expect(file.editype).toBe('edifact');
  });

  it('REQ-ENG-011 a file of a channel without a route is stored, and its process job reports it', async () => {
    await configure(world, { legs: [] });
    const { artifact: file } = await receive(world, incoming(SMALL));
    expect(file.routeId).toBeUndefined();
    await drainProcess(world);
    expect((await artifact(world, file.id)).error?.code).toBe('CONFIG_INVALID');
  });

  it.each([
    'blobs.put',
    'tracking.createArtifact',
    'tracking.recordInboundSeen',
    'queue.send',
  ] as const)(
    'REQ-ENG-010 NFR-08 AC1 a crash after %s and a re-run give one object and one artifact, processed once',
    async (step) => {
      const { deps, calls } = crashAfter(world, step);
      await expect(receive(world, incoming(SMALL), { deps })).rejects.toThrow(
        `crash after ${step}`,
      );
      expect(calls.includes('tracking.createArtifact')).toBe(step !== 'blobs.put');

      const { artifact: file, duplicate } = await receive(world, incoming(SMALL));
      expect(duplicate).toBe(false);
      expect(world.puts).toEqual([file.blob?.key]);
      await drainProcess(world);
      expect((await artifact(world, file.id)).status).toBe('ok');
      expect(await documentsOf(world, file.id)).toHaveLength(1);
    },
  );

  it('REQ-ENG-010 a re-run does not take a remote file that changed for the stored one', async () => {
    const { deps } = crashAfter(world, 'tracking.createArtifact');
    await expect(receive(world, incoming(SMALL), { deps })).rejects.toThrow('crash');
    await expect(receive(world, incoming('changed'))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(world.puts).toHaveLength(1);
  });

  it('REQ-BLOB-002 AC3 the object carries tenant id, artifact id and SHA-256, and a read verifies it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spur-receive-'));
    try {
      const blobs = new FolderBlobStore({ root });
      const adapters = { ...world.adapters, blobs };
      const { artifact: file } = await receive(world, incoming(SMALL), { deps: { adapters } });
      const key = file.blob?.key as string;
      const meta = JSON.parse(await readFile(join(root, 'meta', `${key}.json`), 'utf8'));
      expect(meta).toMatchObject({
        tenantId: TENANT,
        artifactId: file.id,
        sha256: sha256Hex(Buffer.from(SMALL)),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    const { artifact: stored } = await receive(world, incoming(SMALL), { runId: run(1) });
    const key = stored.blob?.key as string;
    expect(await readObject(world, key)).toBe(SMALL);
    (world.adapters.blobs as unknown as { tamper(key: string): void }).tamper(key);
    await expect(world.adapters.blobs.get(key)).rejects.toMatchObject({ code: 'INTERNAL' });
  });
});

describe('poll', () => {
  function poller() {
    const { clock, tracking } = world.adapters;
    const remote = new FakeRemote({ clock });
    remote.put('in/a.edi', Buffer.from(SMALL), new Date('2026-12-23T09:00:00Z'));
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registry.registerInbound(createFakeInboundAdapter(remote));
    const secrets = new MemorySecretStore();
    const deps: PollDeps = {
      tenantId: TENANT,
      registry,
      secrets,
      state: createChannelStateStore(tracking, clock, TENANT),
      sink: createReceiveSink(world.deps),
      clock,
      logger: world.deps.log,
      runId: RUN,
    };
    const poll = async () => {
      await secrets.put('channel/fake', { password: 'fake-password' });
      return pollChannel(channel({ postAction: 'delete' }), deps);
    };
    return { remote, poll };
  }

  it('REQ-CH-002 NFR-08 AC2 the remote file is deleted only after object and artifact are committed', async () => {
    const { remote, poll } = poller();
    const order: string[] = [];
    const { tracking } = world.adapters;
    const create = tracking.createArtifact.bind(tracking);
    vi.spyOn(tracking, 'createArtifact').mockImplementation(async (...args) => {
      order.push(`${world.puts.length} object`);
      const made = await create(...args);
      order.push('artifact');
      return made;
    });
    const remove = remote.remove.bind(remote);
    vi.spyOn(remote, 'remove').mockImplementation((path) => {
      order.push('delete');
      remove(path);
    });
    expect(await poll()).toMatchObject({ received: 1, failed: 0 });
    expect(order).toEqual(['1 object', 'artifact', 'delete']);
  });

  it('REQ-CH-002 AC2 a sink whose put fails rejects, and the post-action is not called', async () => {
    const { remote, poll } = poller();
    vi.spyOn(world.adapters.blobs, 'put').mockRejectedValue(new SpurError('INTERNAL', 'no space'));
    expect(await poll()).toMatchObject({ received: 0, failed: 1, errorCode: 'INTERNAL' });
    expect(remote.log).toEqual([]);
    expect(remote.files.has('in/a.edi')).toBe(true);
    expect(world.batches).toEqual([]);
  });
});

describe('duplicates', () => {
  /** Receives and processes a first file, then receives `file` as a new arrival. */
  async function second(settings: Record<string, unknown>, file = incoming(SMALL)) {
    const on = channel(settings);
    // The process job reads the duplicate policy from the snapshot's channel (Q-862).
    const { configSnapshots } = world.adapters;
    const config = await configSnapshots.current(TENANT);
    await configSnapshots.publish(TENANT, {
      ...config,
      version: config.version + 1,
      channels: [on],
    });
    const { artifact: first } = await receive(world, incoming(SMALL), { on, runId: run(1) });
    await drainProcess(world);
    world.batches.length = 0;
    return { first, ...(await receive(world, file, { on, runId: run(2) })) };
  }

  /** The duplicate waits `queued` for its one process job, which refuses it (Q-862, Q-896). */
  async function refused(file: Artifact): Promise<Artifact> {
    expect(file).toMatchObject({ status: 'queued', stage: 'received' });
    expect(world.batches).toEqual([[expect.objectContaining({ artifactId: file.id })]]);
    await drainProcess(world);
    expect(await documentsOf(world, file.id)).toEqual([]);
    return artifact(world, file.id);
  }

  it('REQ-CH-003 AC4 Q-896 skip discards the duplicate with an info event, through its process job', async () => {
    const { first, artifact: file, duplicate } = await second({ duplicatePolicy: 'skip' });
    expect(duplicate).toBe(true);
    expect(await refused(file)).toMatchObject({ status: 'discarded', stage: 'received' });
    expect(await events(world, file.id)).toMatchObject([
      { level: 'info', code: 'DUPLICATE_FILE', data: { firstArtifactId: first.id } },
    ]);
  });

  it('REQ-CH-003 Q-254 AC4 Q-896 error, the default, fails the duplicate with DUPLICATE_FILE', async () => {
    const { first, artifact: file, duplicate } = await second({});
    expect(duplicate).toBe(true);
    expect(await refused(file)).toMatchObject({
      status: 'error',
      error: { code: 'DUPLICATE_FILE', details: { firstArtifactId: first.id } },
    });
    expect(await events(world, file.id)).toMatchObject([
      { level: 'error', code: 'DUPLICATE_FILE' },
    ]);
  });

  it.each(['error', 'skip'] as const)(
    'REQ-CH-003 NFR-09 Q-896 a duplicate of a file of three chunks (%s) gets one root job and no chunk jobs, and is refused',
    async (duplicatePolicy) => {
      const on = channel({ duplicatePolicy });
      const config = await world.adapters.configSnapshots.current(TENANT);
      await world.adapters.configSnapshots.publish(TENANT, {
        ...config,
        version: config.version + 1,
        channels: [on],
      });
      const { artifact: first } = await receive(world, incoming(THREE_CHUNKS), {
        on,
        runId: run(1),
      });
      // The first receipt is cut into chunks, as every file of this size is.
      expect(world.batches.flat().every((j) => j.chunk !== undefined)).toBe(true);
      await drainProcess(world);
      world.batches.length = 0;

      const { artifact: file, duplicate } = await receive(world, incoming(THREE_CHUNKS), {
        on,
        runId: run(2),
      });
      expect(duplicate).toBe(true);
      // Chunk jobs skip the process-stage duplicate check, so a chunked duplicate would go out again.
      expect(world.batches).toEqual([
        [expect.objectContaining({ artifactId: file.id, stage: 'received' })],
      ]);
      expect(world.batches.flat().some((j) => j.chunk !== undefined)).toBe(false);
      await drainProcess(world);
      expect(await artifact(world, file.id)).toMatchObject(
        duplicatePolicy === 'error'
          ? {
              status: 'error',
              error: { code: 'DUPLICATE_FILE', details: { firstArtifactId: first.id } },
            }
          : { status: 'discarded' },
      );
      expect((await world.adapters.tracking.listChildren(TENANT, file.id)).items).toEqual([]);
    },
  );

  it('REQ-CH-003 AC4 allow processes both files', async () => {
    const { first, artifact: file, duplicate } = await second({ duplicatePolicy: 'allow' });
    expect(duplicate).toBe(true);
    expect(file.id).not.toBe(first.id);
    await drainProcess(world);
    for (const { id } of [first, file]) {
      expect((await artifact(world, id)).status).toBe('ok');
      expect(await documentsOf(world, id)).toHaveLength(1);
    }
  });

  it('REQ-CH-003 AC4 the same bytes under another name, or other bytes, are no duplicate', async () => {
    const renamed = await second({}, incoming(SMALL, 'other.edi'));
    expect(renamed).toMatchObject({ duplicate: false, artifact: { status: 'queued' } });
    const changed = await receive(world, incoming(`${SMALL}\n`), { runId: run(3) });
    expect(changed.duplicate).toBe(false);
  });

  it('REQ-CH-003 AC4 the same name and bytes on another channel are no duplicate', async () => {
    await receive(world, incoming(SMALL), { runId: run(1) });
    const on = channel({}, { id: '01900000-0000-7000-8000-0000000000c2' });
    expect((await receive(world, incoming(SMALL), { on, runId: run(2) })).duplicate).toBe(false);
  });

  it('REQ-CH-003 Q-254 AC4 the window ends after duplicateWindowDays, 30 by default', async () => {
    const { clock } = world.adapters;
    const arrive = async (n: number, on = channel()) =>
      (await receive(world, incoming(SMALL), { on, runId: run(n) })).duplicate;
    expect(await arrive(1)).toBe(false);
    clock.advanceSeconds(30 * DAY - 1);
    expect(await arrive(2)).toBe(true);
    clock.advanceSeconds(1);
    const twoDays = channel({ duplicateWindowDays: 2 });
    expect(await arrive(3, twoDays)).toBe(false);
    clock.advanceSeconds(2 * DAY);
    expect(await arrive(4, twoDays)).toBe(false);
  });

  it.each(['skip', 'error'] as const)(
    'REQ-CH-003 Q-896 a crash while a duplicate is received (%s), then a re-run, refuses it once',
    async (duplicatePolicy) => {
      const on = channel({ duplicatePolicy });
      // The process job reads the duplicate policy from the snapshot's channel (Q-862).
      const config = await world.adapters.configSnapshots.current(TENANT);
      await world.adapters.configSnapshots.publish(TENANT, {
        ...config,
        version: config.version + 1,
        channels: [on],
      });
      await receive(world, incoming(SMALL), { on, runId: run(1) });
      await drainProcess(world);
      const steps = ['tracking.recordInboundSeen', 'queue.send'] as const;
      const ids: string[] = [];
      for (const [i, step] of steps.entries()) {
        const runId = run(10 + i);
        const { deps } = crashAfter(world, step);
        await receive(world, incoming(SMALL), { on, runId, deps }).catch(() => undefined);
        world.adapters.clock.advanceSeconds(2);
        const again = await receive(world, incoming(SMALL), { on, runId });
        expect(again).toMatchObject({ duplicate: true, artifact: { status: 'queued' } });
        ids.push(again.artifact.id);
      }
      await drainProcess(world);
      for (const id of ids) {
        expect(await artifact(world, id)).toMatchObject({
          status: duplicatePolicy === 'skip' ? 'discarded' : 'error',
        });
        expect(await documentsOf(world, id)).toEqual([]);
      }
    },
  );

  it('REQ-CH-003 Q-269 a duplicate sends the job of a first file that lost it', async () => {
    const { deps } = crashAfter(world, 'tracking.recordInboundSeen');
    await expect(receive(world, incoming(SMALL), { deps, runId: run(1) })).rejects.toThrow('crash');
    // The next poll is another run, so the file arrives as a new one.
    const { artifact: file, duplicate } = await receive(world, incoming(SMALL), { runId: run(2) });
    expect(duplicate).toBe(true);
    await drainProcess(world);
    const firstId = (await artifact(world, file.id)).error?.details?.firstArtifactId as string;
    expect((await artifact(world, firstId)).status).toBe('ok');
    expect(await documentsOf(world, firstId)).toHaveLength(1);
  });
});

describe('archive', () => {
  const PREFIX = `t/${TENANT}/archive/${CHANNEL}/2026/12`;
  const on = channel({}, { archive: true });
  const archived = () => world.puts.filter((key) => key.includes('/archive/'));

  it('REQ-CH-012 AC5 archive on stores a copy under the archive prefix, off stores none', async () => {
    await receive(world, incoming(SMALL), { runId: run(1) });
    expect(archived()).toEqual([]);
    await receive(world, incoming(SMALL, 'b#2.edi'), { on, runId: run(2) });
    expect(archived()).toEqual([`${PREFIX}/b#2.edi`]);
    expect(await readObject(world, `${PREFIX}/b#2.edi`)).toBe(SMALL);
  });

  it('REQ-CH-012 REQ-BLOB-001 Q-269 a reused name keeps both copies, the same bytes only one', async () => {
    await receive(world, incoming(SMALL), { on, runId: run(1) });
    await receive(world, incoming(SMALL), { on, runId: run(2) });
    expect(archived()).toEqual([`${PREFIX}/orders.edi`]);
    const other = await receive(world, incoming('other'), { on, runId: run(3) });
    const key = `${PREFIX}/orders.edi.${other.artifact.id}`;
    expect(archived()).toEqual([`${PREFIX}/orders.edi`, key]);
    expect(await readObject(world, key)).toBe('other');
    expect(await readObject(world, `${PREFIX}/orders.edi`)).toBe(SMALL);
  });

  it.each([
    ['../../x', '.._.._x'],
    ['..', '_'],
    ['a\\b\u0000', 'a_b_'],
    ['n'.repeat(400), 'n'.repeat(200)],
  ])('REQ-CH-012 the name %j cannot leave the archive prefix', async (name, segment) => {
    await receive(world, incoming(SMALL, name), { on });
    expect(archived()).toEqual([`${PREFIX}/${segment}`]);
  });
});

describe('size cap', () => {
  const deps = { maxFileBytes: 10 };

  it('NFR-06 AC6 a file at the cap is received', async () => {
    const { artifact: file } = await receive(world, incoming('x'.repeat(10)), { deps });
    expect(await readObject(world, file.blob?.key as string)).toHaveLength(10);
  });

  it.each([
    ['a listed size', { size: 11 }],
    ['no listed size', {}],
    ['a listed size that is too small', { size: 1 }],
  ])(
    'NFR-06 AC6 one byte over fails with FILE_TOO_LARGE and stores nothing (%s)',
    async (_n, over) => {
      const createArtifact = vi.spyOn(world.adapters.tracking, 'createArtifact');
      const file = incoming('x'.repeat(11), 'big.edi', over);
      await expect(receive(world, file, { deps })).rejects.toMatchObject({
        code: 'FILE_TOO_LARGE',
      });
      expect(world.puts).toEqual([]);
      expect(createArtifact).not.toHaveBeenCalled();
      expect(world.batches).toEqual([]);
    },
  );

  it('NFR-06 Q-254 AC6 the default cap is 50 MB, to the byte', async () => {
    expect(maxFileBytesFrom({})).toBe(52_428_800);
    const at = await receive(world, incoming(Buffer.alloc(DEFAULT_MAX_FILE_BYTES, 0x20)));
    expect(at.artifact.status).toBe('queued');
    const over = incoming(Buffer.alloc(DEFAULT_MAX_FILE_BYTES + 1, 0x20), 'over.edi');
    await expect(receive(world, over)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
  });

  it('NFR-06 Q-254 the cap is read from the environment, and a bad value is refused', () => {
    expect(maxFileBytesFrom({ SPUR_MAX_FILE_BYTES: '1000' })).toBe(1000);
    for (const SPUR_MAX_FILE_BYTES of ['0', '-1', '50MB', '', '1.5']) {
      expect(() => maxFileBytesFrom({ SPUR_MAX_FILE_BYTES })).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    }
  });

  it('REQ-CH-002 an aborted poll stops the download and stores nothing', async () => {
    const sink = createReceiveSink(world.deps);
    const signal = AbortSignal.abort();
    await expect(
      sink.receive(TENANT, channel(), incoming(SMALL), { runId: RUN, signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(world.puts).toEqual([]);
  });
});

describe('an artifact id chosen by the caller', () => {
  it('REQ-CH-008 Q-052 Q-106 AC9 a repeat rejects with CONFLICT and stores no second object', async () => {
    const first = await receive(world, incoming(SMALL), { artifactId: CHOSEN });
    expect(first.artifact.id).toBe(CHOSEN);
    for (const body of [SMALL, 'other']) {
      await expect(
        receive(world, incoming(body), { artifactId: CHOSEN, runId: run(2) }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    }
    expect(world.puts).toEqual([first.artifact.blob?.key]);
    expect(world.batches).toHaveLength(1);
  });

  it('REQ-CH-008 Q-106 AC9 of two receives at the same time one wins', async () => {
    const results = await Promise.allSettled(
      [1, 2].map((n) => receive(world, incoming(SMALL), { artifactId: CHOSEN, runId: run(n) })),
    );
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { code: 'CONFLICT' },
    });
    expect(world.puts).toHaveLength(1);
    expect(world.batches).toHaveLength(1);
  });

  it('REQ-ENG-010 AC1 a crash after the put, then a re-run with the same id, gives one object', async () => {
    const { deps } = crashAfter(world, 'blobs.put');
    const opts = { artifactId: CHOSEN };
    await expect(receive(world, incoming(SMALL), { ...opts, deps })).rejects.toThrow('crash');
    expect(await world.adapters.tracking.getArtifact(TENANT, CHOSEN)).toBeNull();
    const { artifact: file } = await receive(world, incoming(SMALL), { ...opts, runId: run(2) });
    expect(world.puts).toEqual([file.blob?.key]);
  });
});

it('REQ-ENG-002 an empty file is stored, and its process job settles it', async () => {
  const { artifact: file } = await receive(world, incoming(''));
  await world.adapters.queue.pump({
    ingest: async () => [],
    process: processHandler(world),
    flush: async () => [],
    deliver: async () => [],
    large: async () => [],
    webhook: async () => [],
  });
  expect((await artifact(world, file.id)).error?.code).toBe('CONFIG_INVALID');
});
