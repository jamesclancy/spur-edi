import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEMO_IDS } from '@spur/db';
import type { Artifact, JobQueue } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import {
  demoSetup,
  dropSample,
  finishedRun,
  indexedInboundFiles,
  lineage,
  memoryRuntime,
  outboundFiles,
  startDemoWorker,
  TENANT,
  waitFor,
} from './support.ts';

// WP-310 on memory adapters and a blob folder: the `pnpm dev:lite` flow, run on every PR.
// test/int/ runs the same flow on the compose services.

const shape = ({ kind, direction, stage, status }: Artifact) => ({
  kind,
  direction,
  stage,
  status,
});

const DEMO_LINEAGE = [
  { kind: 'file', direction: 'in', stage: 'received', status: 'ok' },
  { kind: 'document', direction: 'in', stage: 'parsed', status: 'ok' },
  { kind: 'document', direction: 'out', stage: 'translated', status: 'ok' },
  { kind: 'file', direction: 'out', stage: 'sent', status: 'ok' },
];

async function outboundFile(setup: Awaited<ReturnType<typeof demoSetup>>): Promise<string> {
  const [name] = await waitFor(async () => {
    const files = await outboundFiles(setup);
    return files.length > 0 ? files : undefined;
  });
  return name ?? '';
}

describe('local worker on the demo route (WP-310)', () => {
  it('AC2 section 4 dev:lite processes a file dropped into the demo folder end to end', async () => {
    const setup = await demoSetup();
    const worker = await startDemoWorker(setup);
    const { tracking, search } = worker.runtime.adapters;
    expect(worker.sources.channels).toEqual([`${TENANT}/${DEMO_IDS.channels.in}`]);

    await dropSample(setup);
    const name = await outboundFile(setup);
    const written = JSON.parse(await readFile(join(setup.folders.outbound, name), 'utf8'));
    expect(written).toMatchObject({
      header: { orderNumber: 'PO-DEMO-1', buyer: { id: 'RETAILCO' } },
    });

    const [indexed] = await waitFor(async () => {
      const found = await indexedInboundFiles(search);
      return found.length > 0 ? found : undefined;
    });
    const file = await tracking.getArtifact(TENANT, indexed?.id ?? '');
    if (file === null) throw new Error('no inbound file');
    const run = await finishedRun(tracking, file.runId);
    const all = [file, ...(await lineage(tracking, file.id))];
    expect(all.map(shape)).toEqual(DEMO_LINEAGE);
    expect(run).toMatchObject({
      trigger: 'event',
      status: 'ok',
      counts: { pending: 0, ok: 4, error: 0 },
    });
  });

  it('AC4 REQ-SRCH-001 the artifacts of a dropped file are in the memory index within 5 seconds', async () => {
    const setup = await demoSetup();
    const worker = await startDemoWorker(setup);
    const { tracking, search } = worker.runtime.adapters;
    await dropSample(setup);
    await outboundFile(setup);
    const done = Date.now();

    const [indexed] = await indexedInboundFiles(search);
    const all = [
      indexed?.id ?? '',
      ...(await lineage(tracking, indexed?.id ?? '')).map((a) => a.id),
    ];
    const expected = await Promise.all(all.map((id) => tracking.getArtifact(TENANT, id)));
    await waitFor(async () => {
      const page = await search.query(
        TENANT,
        { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' },
        { first: 50 },
      );
      const byId = new Map(page.items.map((d) => [d.id, d]));
      // Indexed in the state tracking holds now, not only once.
      return expected.every((a) => a !== null && byId.get(a.id)?.status === a.status)
        ? true
        : undefined;
    }, 5_000);
    expect(Date.now() - done).toBeLessThan(5_000);
  });

  it('AC5 REQ-ENG-003 NFR-09 a worker stopped mid-run and started again completes the run with no duplicates', async () => {
    const setup = await demoSetup();
    const runtime = await memoryRuntime(setup);
    // Stop the worker as soon as the process job hands over to deliver: the deliver job is then
    // queued and not started, so the run is half done.
    const queue = runtime.adapters.queue;
    const send = queue.send.bind(queue);
    let stop: (() => Promise<void>) | undefined;
    let stopped: Promise<void> | undefined;
    queue.send = (async (name, jobs, opts) => {
      await send(name, jobs, opts);
      if (name === 'deliver' && stopped === undefined) stopped = stop?.();
    }) as JobQueue['send'];

    const first = await startDemoWorker(setup, { runtime });
    stop = first.stop;
    await dropSample(setup);
    await waitFor(async () => (stopped === undefined ? undefined : true));
    await stopped;
    expect(await outboundFiles(setup)).toEqual([]);
    const [indexed] = await waitFor(async () => {
      const found = await indexedInboundFiles(runtime.adapters.search);
      return found.length > 0 ? found : undefined;
    });
    const runId = indexed?.runId ?? '';
    expect((await runtime.adapters.tracking.getRun(TENANT, runId))?.status).toBe('running');

    await startDemoWorker(setup, { runtime });
    await outboundFile(setup);
    const run = await finishedRun(runtime.adapters.tracking, runId);
    expect(run).toMatchObject({ status: 'ok', counts: { pending: 0, ok: 4, error: 0 } });
    // One of each artifact and one outbound file, as in an uninterrupted run.
    const all = await lineage(runtime.adapters.tracking, indexed?.id ?? '');
    expect(all.map(shape)).toEqual(DEMO_LINEAGE.slice(1));
    expect(await outboundFiles(setup)).toHaveLength(1);
  });

  it('AC3 section 8 manual: submitInbound on the running worker processes one file', async () => {
    const setup = await demoSetup();
    const worker = await startDemoWorker(setup);
    const { Readable } = await import('node:stream');
    const { DEMO_SAMPLE_ORDERS } = await import('@spur/db');
    const run = await worker.runs.submitInbound(
      TENANT,
      {
        channelId: DEMO_IDS.channels.in,
        file: {
          remoteId: 'upload/1',
          name: 'upload.edi',
          open: async () => Readable.from([Buffer.from(DEMO_SAMPLE_ORDERS)]),
        },
      },
      'test',
    );
    expect(run.trigger).toBe('manual');
    expect(await finishedRun(worker.runtime.adapters.tracking, run.id)).toMatchObject({
      status: 'ok',
    });
  });
});

describe('the large-file path on the local worker (CR-044)', () => {
  it('CR-044 AC3 dev:lite consumes the large queue: a file above the lowered Lambda cap is processed end to end', async () => {
    const setup = await demoSetup({ SPUR_MAX_FILE_BYTES: '100' });
    const worker = await startDemoWorker(setup);
    const { tracking, search } = worker.runtime.adapters;

    await dropSample(setup);
    const name = await outboundFile(setup);
    const written = JSON.parse(await readFile(join(setup.folders.outbound, name), 'utf8'));
    expect(written).toMatchObject({ header: { orderNumber: 'PO-DEMO-1' } });
    const [indexed] = await waitFor(async () => {
      const found = await indexedInboundFiles(search);
      return found.length > 0 ? found : undefined;
    });
    const file = await tracking.getArtifact(TENANT, indexed?.id ?? '');
    // Only a file above the Lambda cap records its size: it went through `large`.
    expect(file?.blob?.length).toBeGreaterThan(100);
    const run = await finishedRun(tracking, file?.runId ?? '');
    expect(run).toMatchObject({ status: 'ok', counts: { pending: 0, ok: 4, error: 0 } });
  });
});
