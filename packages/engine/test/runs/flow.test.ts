// Event and manual runs: the whole flow, the sources that start it, and what a failed start leaves.
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseS3Event } from '@spur/channels';
import { MemoryS3Server } from '@spur/channels/testing';
import type { SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { createRunFunctions } from '../../src/index.ts';
import { TENANT } from '../framework/support.ts';
import {
  artifact,
  CHANNEL,
  documentsOf,
  interchange,
  ordersMessage,
  ROUTE,
} from '../parse/support.ts';
import { incoming, MANY, SMALL, THREE_CHUNKS } from '../receive/support.ts';
import { publish } from '../translate/support.ts';
import {
  ACTOR,
  atStage,
  descendants,
  type FlowWorld,
  filesIn,
  flowWorld,
  pushAndWork,
  runOf,
  work,
} from './support.ts';

const submit = (body: string, name = 'orders.edi') => ({
  channelId: CHANNEL,
  file: incoming(body, name),
});

/** A push inbox that holds one file, and the object its event names. */
function inbox(world: FlowWorld) {
  const server = new MemoryS3Server({ clock: world.adapters.clock });
  const key = `t/${TENANT}/inbox/${CHANNEL}/orders.edi`;
  server.createBucket('payload');
  server.putObject('payload', key, Buffer.from(SMALL));
  const s3 = server.factory({ region: 'eu-central-1', forcePathStyle: true });
  const [object] = parseS3Event({
    Records: [
      {
        eventSource: 'aws:s3',
        eventName: 'ObjectCreated:Put',
        s3: { bucket: { name: 'payload' }, object: { key } },
      },
    ],
  });
  if (object === undefined) throw new Error('no object');
  return { object, s3 };
}

describe('event runs', () => {
  it('REQ-ENG-001 REQ-TRK-003 AC1 a dropped ORDERS file ends as a sent file under an ok run', async () => {
    const world = await flowWorld();
    const { channels } = await world.adapters.configSnapshots.current(TENANT);
    const channel = channels.find((c) => c.id === CHANNEL);
    if (channel === undefined) throw new Error('no channel');
    const watcher = world.runs.watchFolder(TENANT, channel, { stableMs: 5, rescanMs: 20 });
    try {
      await writeFile(join(world.folders.in, '.orders.tmp'), SMALL);
      await rename(join(world.folders.in, '.orders.tmp'), join(world.folders.in, 'orders.edi'));
      await vi.waitFor(() => expect(world.jobs).toHaveLength(1), 5_000);
    } finally {
      watcher.close();
    }
    const [{ job } = { job: undefined }] = world.jobs;
    if (job === undefined) throw new Error('no job');
    expect(await runOf(world, job.runId)).toMatchObject({
      trigger: 'event',
      routeId: ROUTE,
      status: 'running',
      counts: { pending: 1, ok: 0, error: 0 },
    });

    await work(world);
    const all = await descendants(world, job.artifactId);
    expect(
      all.map(({ kind, direction, stage, status }) => [kind, direction, stage, status]),
    ).toEqual([
      ['document', 'in', 'parsed', 'ok'],
      ['document', 'out', 'translated', 'ok'],
      ['file', 'out', 'sent', 'ok'],
    ]);
    const written = Object.values(await filesIn(world.folders.out));
    expect(written.map((text) => JSON.parse(text).header.orderNumber)).toEqual(['PO-1']);
    expect(await runOf(world, job.runId)).toMatchObject({
      status: 'ok',
      endedAt: expect.any(String),
      counts: { pending: 0, ok: 4, error: 0 },
    });
  });

  it('REQ-ENG-015 AC7 a single-document file uses at most three queue messages', async () => {
    const world = await flowWorld();
    await pushAndWork(world, SMALL);
    expect(world.jobs.map((j) => j.queue)).toEqual(['process', 'deliver']);
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
  });

  it('REQ-ENG-008 REQ-TRK-003 a file cut into chunks completes its run once every chunk is done', async () => {
    const world = await flowWorld();
    // No mapping runs, which keeps 1,200 documents fast.
    await publish(world, { translationRules: [] });
    const { runId } = await pushAndWork(world, THREE_CHUNKS);
    expect(await runOf(world, runId)).toMatchObject({
      status: 'error',
      counts: { pending: 0, ok: 1 + 3, error: MANY },
    });
  }, 30_000);

  it('REQ-TRK-003 a failed document ends the run in error', async () => {
    const world = await flowWorld();
    const bad = ordersMessage('2').replace('BGM+220+PO-2+9', 'XXX+1');
    const { runId } = await pushAndWork(world, interchange([ordersMessage('1'), bad]));
    expect(await runOf(world, runId)).toMatchObject({
      status: 'error',
      counts: { pending: 0, ok: 4, error: 1 },
    });
  });

  it('section 8 an S3 inbox object is received under an event run', async () => {
    const world = await flowWorld();
    const { object, s3 } = inbox(world);
    const { artifactId } = await world.runs.receiveInboxObject(object, s3);
    await work(world);
    const { runId, filename } = await artifact(world, artifactId);
    expect(filename).toBe('orders.edi');
    expect(await runOf(world, runId)).toMatchObject({ trigger: 'event', status: 'ok' });

    const unknown = { ...object, channelId: ROUTE };
    await expect(world.runs.receiveInboxObject(unknown, s3)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('CR-031 a repeated S3 inbox event goes on in the run its worker started', async () => {
    const world = await flowWorld();
    const { object, s3 } = inbox(world);
    const runId = crypto.randomUUID();
    vi.spyOn(world.adapters.blobs, 'put').mockRejectedValueOnce(new Error('down'));
    await expect(world.runs.receiveInboxObject(object, s3, { runId })).rejects.toThrow('down');
    expect(await runOf(world, runId)).toMatchObject({ status: 'running' });
    const { artifactId } = await world.runs.receiveInboxObject(object, s3, { runId });
    await work(world);
    expect((await artifact(world, artifactId)).runId).toBe(runId);
    expect(await runOf(world, runId)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 4, error: 0 },
    });
  });

  it('CR-031 a failed S3 inbox receive without a run id ends its run in error', async () => {
    const world = await flowWorld();
    const { object, s3 } = inbox(world);
    const created = vi.spyOn(world.adapters.tracking, 'createRun');
    vi.spyOn(world.adapters.blobs, 'put').mockRejectedValueOnce(new Error('down'));
    await expect(world.runs.receiveInboxObject(object, s3)).rejects.toThrow('down');
    const id = created.mock.calls[0]?.[1].id ?? '';
    expect(await runOf(world, id)).toMatchObject({ status: 'error' });
  });

  it('Q-106 REQ-CH-008 each http-in request gets an event run', async () => {
    const world = await flowWorld();
    const { channels } = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, {
      channels: channels.map((c) =>
        c.id === CHANNEL
          ? { ...c, type: 'http-in', settings: { auth: 'apiKey' }, secretRef: 'channel/http' }
          : c,
      ),
    });
    await world.adapters.secrets.put('channel/http', { apiKey: 'test-key' });
    const handler = world.runs.httpInHandler();
    const response = await handler(
      new Request(`http://localhost/inbound/${TENANT}/${CHANNEL}`, {
        method: 'POST',
        headers: { 'x-spur-api-key': 'test-key', 'content-type': 'application/edifact' },
        body: SMALL,
      }),
    );
    expect(response.status).toBe(202);
    const { artifactId } = (await response.json()) as { artifactId: string };
    await work(world);
    const { runId } = await artifact(world, artifactId);
    expect(await runOf(world, runId)).toMatchObject({ trigger: 'event', status: 'ok' });
  });

  it('CR-031 a refused duplicate ends its run', async () => {
    const world = await flowWorld();
    await pushAndWork(world, SMALL);
    // Q-896: refused by its process job, whose handler then checks the run.
    const duplicate = await pushAndWork(world, SMALL);
    expect(duplicate).toMatchObject({ status: 'error', error: { code: 'DUPLICATE_FILE' } });
    expect(await runOf(world, duplicate.runId)).toMatchObject({
      status: 'error',
      counts: { pending: 0, ok: 0, error: 1 },
    });
  });

  it('section 8 a receive that stores nothing ends its run in error', async () => {
    const world = await flowWorld();
    const runs = createRunFunctions({ ...world.deps, maxFileBytes: 10 });
    const created = vi.spyOn(world.adapters.tracking, 'createRun');
    await expect(runs.submitInbound(TENANT, submit(SMALL), ACTOR)).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE',
    });
    const id = created.mock.calls[0]?.[1].id ?? '';
    expect(await runOf(world, id)).toMatchObject({ status: 'error', counts: { pending: 0 } });
  });

  it('CR-031 a starter that is repeated keeps its run', async () => {
    const world = await flowWorld();
    const runId = crypto.randomUUID();
    const first = await world.runs.startEventRun(TENANT, { channelId: CHANNEL, runId });
    world.adapters.clock.advanceSeconds(60);
    expect(await world.runs.startEventRun(TENANT, { channelId: CHANNEL, runId })).toEqual(first);
  });

  it('CR-031 a receive that failed and is repeated completes its run once, after the work', async () => {
    const world = await flowWorld();
    const { channels } = await world.adapters.configSnapshots.current(TENANT);
    const channel = channels.find((c) => c.id === CHANNEL) as CompiledChannel;
    const runId = crypto.randomUUID();
    const receive = (name = 'orders.edi') =>
      world.runs.eventSink.receive(TENANT, channel, incoming(SMALL, name), { runId });
    vi.spyOn(world.adapters.blobs, 'put').mockRejectedValueOnce(new Error('down'));
    await expect(receive()).rejects.toThrow('down');
    expect(await runOf(world, runId)).toMatchObject({ status: 'running', counts: { pending: 0 } });

    const { artifactId } = await receive();
    expect(await runOf(world, runId)).toMatchObject({ status: 'running', counts: { pending: 1 } });
    const flushed: string[] = [];
    await work(world, {
      ...world.deps,
      beforeRunCompletes: async (_, run) => {
        flushed.push(run.id);
      },
    });
    const done = await runOf(world, runId);
    expect(done).toMatchObject({ status: 'ok', counts: { pending: 0, ok: 4, error: 0 } });
    expect(flushed).toEqual([runId]);

    // A repeat of the finished file changes nothing, and another file is refused.
    expect((await receive()).artifactId).toBe(artifactId);
    await expect(receive('other.edi')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await runOf(world, runId)).toEqual(done);
  });
});

describe('manual runs', () => {
  it('REQ-API-009 AC2 AC9 submitInbound returns its run before the work and the file is processed', async () => {
    const world = await flowWorld();
    const run = await world.runs.submitInbound(TENANT, submit(SMALL), ACTOR);
    expect(run).toMatchObject({ trigger: 'manual', routeId: ROUTE, status: 'running' });
    expect(await filesIn(world.folders.out)).toEqual({});
    await work(world);
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 4, error: 0 },
    });
    const file = await artifact(world, world.jobs[0]?.job.artifactId ?? '');
    expect(atStage(await documentsOf(world, file.id), 'parsed')).toHaveLength(1);
  });

  it('section 8 submitInbound refuses an unknown or outbound channel and invalid input', async () => {
    const { runs } = await flowWorld();
    const file = incoming(SMALL);
    const code = async (promise: Promise<unknown>) =>
      promise.then(
        () => 'none',
        (e: unknown) => (e as SpurError).code,
      );
    expect(await code(runs.submitInbound(TENANT, { channelId: ROUTE, file }, ACTOR))).toBe(
      'NOT_FOUND',
    );
    expect(await code(runs.submitInbound(TENANT, { channelId: 'x', file }, ACTOR))).toBe(
      'CONFIG_INVALID',
    );
    expect(await code(runs.submitInbound(TENANT, submit(SMALL), ''))).toBe('CONFIG_INVALID');
    expect(await code(runs.submitInbound('t', submit(SMALL), ACTOR))).toBe('CONFIG_INVALID');
  });

  it('section 8 REQ-API-009 WP-309d runRoute starts a manual run of a route with a pollable channel', async () => {
    const { runs } = await flowWorld();
    expect(await runs.runRoute(TENANT, ROUTE, ACTOR)).toMatchObject({
      trigger: 'manual',
      status: 'running',
      routeId: ROUTE,
    });
    await expect(runs.runRoute(TENANT, CHANNEL, ACTOR)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
