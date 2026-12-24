import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as local from '@spur/adapters-local';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildLocalRuntime } from '../../src/local/index.ts';
import { silentLog } from './support.ts';

vi.mock('@spur/adapters-local', async (original) => {
  const actual = await original<typeof import('@spur/adapters-local')>();
  return { ...actual, createAdapters: vi.fn(actual.createAdapters) };
});

const TENANT = '0190a000-0000-7000-8000-000000000001';
const ARTIFACT_ID = '0190a000-0000-7000-8000-0000000000a1';
const WINDOW = { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' };

describe('local runtime tracking hook (Q-280)', () => {
  it("Q-280 AC4 the memory runtime uses the set's own tracking store and indexes its writes", async () => {
    const root = await mkdtemp(join(tmpdir(), 'spur-runtime-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const created = vi.mocked(local.createAdapters);
    created.mockClear();
    const runtime = await buildLocalRuntime(
      'memory',
      { SPUR_BLOB_DIR: join(root, 'blobs') },
      { logger: silentLog },
    );
    onTestFinished(() => runtime.close());
    const set = created.mock.results[0]?.value as local.LocalAdapterSet;
    expect(created).toHaveBeenCalledTimes(1);
    expect(runtime.adapters.tracking).toBe(set.tracking);
    expect(runtime.adapters.configSnapshots).toBe(set.configSnapshots);
    // WP-310: the memory runtime still swaps in its folder blob store and node-cron schedules.
    expect(runtime.adapters.blobs).toBeInstanceOf(local.FolderBlobStore);
    expect(runtime.adapters.schedules).toBeInstanceOf(local.CronScheduleStore);

    await runtime.adapters.tracking.createArtifact(TENANT, {
      id: ARTIFACT_ID,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: '0190a000-0000-7000-8000-0000000000b1',
    });
    await runtime.indexer.idle();
    const page = await runtime.adapters.search.query(TENANT, WINDOW, {});
    expect(page.items.map((d) => d.id)).toEqual([ARTIFACT_ID]);
  });
});
