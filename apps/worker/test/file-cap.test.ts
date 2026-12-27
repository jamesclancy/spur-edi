// WP-715: SPUR_MAX_FILE_BYTES caps merged files at the flush as it caps received files, in the
// local worker and in the Lambda container (NFR-06, backlog #297).
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createAdapters } from '@spur/adapters-local';
import { DEMO_IDS, DEMO_SAMPLE_ORDERS } from '@spur/db';
import { createRunFunctions, fileLimitsFrom } from '@spur/engine';
import type { AdapterSet, Artifact, CompiledConfig, TrackingStore } from '@spur/ports';
import { describe, expect, it, onTestFinished } from 'vitest';
import { buildLambdaContainer } from '../src/aws.ts';
import { demoConfig, demoRouteInput } from '../src/local/index.ts';
import {
  demoSetup,
  dropSample,
  lineage,
  silentLog,
  startDemoWorker,
  TENANT,
  waitFor,
} from './local/support.ts';

/** Below the size of the demo file, so the merged file of its one document is over it too. */
const CAP = '100';

/** The demo snapshot with every outbound leg merging per run. */
const merging = (config: CompiledConfig): CompiledConfig => ({
  ...config,
  routes: config.routes.map((r) => ({
    ...r,
    outbound: r.outbound.map((leg) => ({ ...leg, mergePolicy: { kind: 'per-run' } })),
  })),
});

/** The demo file's merged outbound file once it has failed, found from the inbound file. */
async function failedMergedFile(tracking: TrackingStore): Promise<Artifact> {
  const sha256 = createHash('sha256').update(DEMO_SAMPLE_ORDERS).digest('hex');
  return waitFor(async () => {
    const key = { channelId: DEMO_IDS.channels.in, sha256, filename: 'orders.edi' };
    const seen = await tracking.getInboundSeen(TENANT, key);
    if (seen === null) return undefined;
    const all = await lineage(tracking, seen.firstArtifactId);
    return all.find((a) => a.kind === 'file' && a.direction === 'out' && a.status === 'error');
  });
}

describe('WP-715 SPUR_MAX_FILE_BYTES at the flush', () => {
  it('NFR-06 AC1 a merged file over a lowered cap fails with FILE_TOO_LARGE in the local worker', async () => {
    const setup = await demoSetup({ SPUR_MAX_FILE_BYTES: CAP });
    const worker = await startDemoWorker(setup, {
      publishSnapshots: async (adapters) => {
        await adapters.configSnapshots.publish(
          TENANT,
          merging(demoConfig(setup.input, adapters.clock)),
        );
      },
    });
    await dropSample(setup);
    const merged = await failedMergedFile(worker.runtime.adapters.tracking);
    expect(merged).toMatchObject({
      error: { code: 'FILE_TOO_LARGE', details: { maxBytes: Number(CAP) } },
    });
  });

  it('NFR-06 AC1 a merged file over a lowered cap fails with FILE_TOO_LARGE in the Lambda container', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spur-cap-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const env = {
      SPUR_RUNTIME: 'memory',
      SPUR_BLOB_DIR: join(root, 'blobs'),
      SPUR_QUEUE_POLL_MS: '5',
      SPUR_MAX_FILE_BYTES: CAP,
    };
    const adapters = createAdapters('memory', env, { logger: silentLog });
    const metrics = () => {};
    const container = buildLambdaContainer(env, {
      adapters: adapters as AdapterSet,
      log: silentLog,
      metrics,
    });
    const input = await demoRouteInput(root);
    await adapters.configSnapshots.publish(TENANT, merging(demoConfig(input, adapters.clock)));
    const stop = await adapters.consumer.start(container.worker);
    onTestFinished(stop);

    // A received file above the Lambda cap runs on `large` (CR-044); the flush runs on Lambda.
    const runs = createRunFunctions({
      adapters,
      channels: container.channels,
      log: silentLog,
      metrics,
      ...fileLimitsFrom(env),
    });
    const file = {
      remoteId: 'upload/orders.edi',
      name: 'orders.edi',
      open: async () => Readable.from([Buffer.from(DEMO_SAMPLE_ORDERS)]),
    };
    await runs.submitInbound(TENANT, { channelId: DEMO_IDS.channels.in, file }, 'test');
    const merged = await failedMergedFile(adapters.tracking);
    expect(merged).toMatchObject({
      error: { code: 'FILE_TOO_LARGE', details: { maxBytes: Number(CAP) } },
    });
  });
});
