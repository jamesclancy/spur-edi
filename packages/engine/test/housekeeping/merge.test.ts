// WP-311c AC10: a merge batch's file waiting `queued` for its flush is never listed by GSI5 and never
// sent a job by the queued safety net, under `per-run` and `window` (CR-035 Decision 3, Q-294).
import { type MergePolicy, newId } from '@spur/domain';
import type { Artifact, RunCounterShard } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { QUEUED_SHARD_IDS, STALE_QUEUED_SECONDS, sweepStaleQueued } from '../../src/index.ts';
import { checkRun } from '../../src/runs/complete.ts';
import { ordersFile, x12Order } from '../envelope/support.ts';
import { TENANT, type World } from '../framework/support.ts';
import {
  batchFileOf,
  deliveredFiles,
  engine,
  mergeWorld,
  outboundDocuments,
  processAll,
  pumpAll,
  waitFor,
} from '../merge/support.ts';
import { CHANNEL } from '../parse/support.ts';
import { queuedDeps, type Sent } from './support.ts';

/** A run of one received file; `open` keeps a `per-run` batch from flushing until it is sealed. */
async function oneFileRun(world: World, open: boolean) {
  const { tracking, blobs, clock } = world.adapters;
  const runId = newId(clock);
  await tracking.createRun(TENANT, {
    id: runId,
    trigger: 'event',
    startedAt: clock.now().toISOString(),
    ...(open ? { open: true } : {}),
  });
  const id = newId(clock);
  const key = `t/${TENANT}/in/2026/12/23/${id}`;
  const bytes = Buffer.from(ordersFile());
  await blobs.put(key, bytes, { tenantId: TENANT, artifactId: id, contentType: 'text/plain' });
  await tracking.createArtifact(TENANT, {
    id,
    kind: 'file',
    direction: 'in',
    stage: 'received',
    runId,
    channelId: CHANNEL,
    blob: { key, offset: 0, length: bytes.length },
  });
  return { runId, id };
}

/** Every item GSI5 lists as stale now, over all shards. */
async function listedStale(world: World): Promise<Artifact[]> {
  const before = new Date(
    world.adapters.clock.now().getTime() - STALE_QUEUED_SECONDS * 1000,
  ).toISOString();
  const out: Artifact[] = [];
  for (const shard of QUEUED_SHARD_IDS) {
    const page = await world.adapters.tracking.listStaleQueued(shard as RunCounterShard, before);
    out.push(...page.items);
  }
  return out;
}

async function waitingBatchFile(world: World, fileId: string): Promise<Artifact> {
  const [document] = await outboundDocuments(world, fileId);
  const batchFile = await batchFileOf(world, document?.id ?? '');
  expect(batchFile).toMatchObject({ status: 'queued', stage: 'translated', kind: 'file' });
  return batchFile;
}

describe('merge batch files and the queued safety net', () => {
  it('CR-035 AC10 Q-294 a per-run batch file waiting for its flush is never listed or sent a job, also after the age limit', async () => {
    const policy: MergePolicy = { kind: 'per-run' };
    const world = await mergeWorld(policy, () => [x12Order('PO-1')]);
    const { handlers, delivered, flushes } = engine(world.deps);
    const { runId, id } = await oneFileRun(world, true);
    expect(await processAll(world, [id])).toEqual([]);
    await pumpAll(world, handlers);
    const batchFile = await waitingBatchFile(world, id);

    world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS + 1);
    expect((await listedStale(world)).map((a) => a.id)).not.toContain(batchFile.id);
    const sent: Sent[] = [];
    expect(await sweepStaleQueued(queuedDeps(world, sent), world.adapters.clock.now())).toEqual({
      resent: 0,
      skipped: 0,
      unroutable: 0,
    });
    expect(sent).toEqual([]);
    await pumpAll(world, handlers);
    expect(flushes).toEqual([]);
    expect(await world.adapters.tracking.getArtifact(TENANT, batchFile.id)).toEqual(batchFile);

    // The run's seal, not the net, flushes the batch.
    await world.adapters.tracking.sealRun(TENANT, runId);
    await checkRun(world.deps, TENANT, runId);
    await pumpAll(world, handlers);
    expect(await deliveredFiles(world, delivered)).toHaveLength(1);
  });

  it('CR-035 AC10 a window batch file waiting past the age limit is never listed or sent a job, and its own flush sends it once', async () => {
    const policy: MergePolicy = { kind: 'window', windowSeconds: 3000 };
    const world = await mergeWorld(policy, () => [x12Order('PO-1')]);
    const { handlers, delivered, flushes } = engine(world.deps);
    const { id } = await oneFileRun(world, false);
    expect(await processAll(world, [id])).toEqual([]);
    const batchFile = await waitingBatchFile(world, id);

    const sent: Sent[] = [];
    // Sweep every 15 minutes while the window is open, past the age limit.
    for (let passed = 0; passed < 2700; passed += 900) {
      await waitFor(world, handlers, 900, 30);
      expect((await listedStale(world)).map((a) => a.id)).not.toContain(batchFile.id);
      const result = await sweepStaleQueued(queuedDeps(world, sent), world.adapters.clock.now());
      expect(result.resent).toBe(0);
    }
    expect(sent).toEqual([]);
    expect(delivered).toEqual([]);
    expect((await world.adapters.tracking.getArtifact(TENANT, batchFile.id))?.status).toBe(
      'queued',
    );

    await waitFor(world, handlers, 400, 30);
    expect(await deliveredFiles(world, delivered)).toHaveLength(1);
    expect(flushes.length).toBeGreaterThan(0);
    expect(sent).toEqual([]);
  });
});
