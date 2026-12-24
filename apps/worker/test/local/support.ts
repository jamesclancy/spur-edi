// The local worker on the dev seed's demo route, on memory adapters (`pnpm dev:lite` without
// PostgreSQL: the snapshot is compiled from the seed rows in process).
import { mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEMO_IDS, DEMO_SAMPLE_ORDERS, type DemoRouteInput } from '@spur/db';
import type { LogSink } from '@spur/engine';
import type {
  Artifact,
  ArtifactIndexDoc,
  Run,
  RunCounts,
  SearchIndex,
  TrackingStore,
} from '@spur/ports';
import { onTestFinished } from 'vitest';
import {
  buildLocalRuntime,
  demoConfig,
  demoFolders,
  demoRouteInput,
  type LocalRuntime,
  type LocalWorker,
  type LocalWorkerOptions,
  startLocalWorker,
} from '../../src/local/index.ts';

export const TENANT = DEMO_IDS.tenant;

export const silentLog: LogSink = { info() {}, warn() {}, error() {} };

let compiled: Promise<DemoRouteInput> | undefined;

export interface DemoSetup {
  root: string;
  folders: { inbound: string; outbound: string };
  input: DemoRouteInput;
  env: Record<string, string>;
}

/** Fresh demo folders and an environment for them, removed after the test. */
export async function demoSetup(over: Record<string, string> = {}): Promise<DemoSetup> {
  const root = await mkdtemp(join(tmpdir(), 'spur-local-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  // Compiling the mapping takes a moment; the folders are swapped in per test.
  compiled ??= demoRouteInput(root);
  const folders = demoFolders(root);
  const input = {
    ...(await compiled),
    inboundFolder: folders.inbound,
    outboundFolder: folders.outbound,
  };
  const env = {
    SPUR_RUNTIME: 'memory',
    SPUR_BLOB_DIR: join(root, 'blobs'),
    SPUR_WORKER_TENANTS: TENANT,
    SPUR_WATCH_STABLE_MS: '50',
    SPUR_WATCH_RESCAN_MS: '200',
    SPUR_QUEUE_POLL_MS: '5',
    SPUR_QUEUE_VISIBILITY_SECONDS: '1',
    ...over,
  };
  return { root, folders, input, env };
}

/** A memory runtime, closed after the test. */
export async function memoryRuntime(setup: DemoSetup): Promise<LocalRuntime> {
  const runtime = await buildLocalRuntime('memory', setup.env, { logger: silentLog });
  onTestFinished(() => runtime.close());
  return runtime;
}

/** Starts the worker with the demo snapshot published; stopped after the test. */
export async function startDemoWorker(
  setup: DemoSetup,
  options: LocalWorkerOptions = {},
): Promise<LocalWorker> {
  const worker = await startLocalWorker(setup.env, {
    log: silentLog,
    metrics: () => {},
    publishSnapshots: async (adapters) => {
      await adapters.configSnapshots.publish(TENANT, demoConfig(setup.input, adapters.clock));
    },
    ...options,
  });
  onTestFinished(() => worker.stop());
  return worker;
}

export async function dropSample(setup: DemoSetup, name = 'orders.edi', body = DEMO_SAMPLE_ORDERS) {
  // Written aside and renamed in, as a partner's upload would land.
  const temp = join(setup.root, `${name}.part`);
  await writeFile(temp, body);
  await rename(temp, join(setup.folders.inbound, name));
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function outboundFiles(setup: DemoSetup): Promise<string[]> {
  return (await readdir(setup.folders.outbound)).filter((n) => !n.startsWith('.'));
}

/** The inbound file artifacts the search index holds for the demo channel (AC4). */
export async function indexedInboundFiles(search: SearchIndex): Promise<ArtifactIndexDoc[]> {
  const page = await search.query(
    TENANT,
    {
      kind: 'file',
      direction: 'in',
      channelId: DEMO_IDS.channels.in,
      from: '2000-01-01T00:00:00.000Z',
      to: '2100-01-01T00:00:00.000Z',
    },
    { first: 50 },
  );
  return page.items;
}

/** Every artifact below `id`, parents first. */
export async function lineage(tracking: TrackingStore, id: string): Promise<Artifact[]> {
  const links = [];
  let cursor: string | undefined;
  do {
    const page = await tracking.listChildren(TENANT, id, cursor === undefined ? {} : { cursor });
    links.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== undefined);
  const out: Artifact[] = [];
  for (const link of links) {
    const child = await tracking.getArtifact(TENANT, link.childId);
    if (child === null) throw new Error(`missing ${link.childId}`);
    out.push(child, ...(await lineage(tracking, child.id)));
  }
  return out;
}

export async function finishedRun(
  tracking: TrackingStore,
  runId: string,
): Promise<Run & { counts: RunCounts }> {
  return waitFor(async () => {
    const run = await tracking.getRun(TENANT, runId);
    if (run === null || run.status === 'running') return undefined;
    return { ...run, counts: await tracking.getRunCounts(TENANT, runId) };
  });
}
