// Shared by the receive tests: a memory world with one inbound channel and its route, files to
// receive, and a look at what a receive left behind.
import { Readable } from 'node:stream';
import type { IncomingFile } from '@spur/channels';
import { asDocumentJob, childId, type DocumentJob } from '@spur/domain';
import type { Artifact, CompiledChannel } from '@spur/ports';
import { vi } from 'vitest';
import {
  createProcessStage,
  createQueueHandler,
  createReceiveSink,
  type ReceiveDeps,
} from '../../src/index.ts';
import { drain, RUN, TENANT, type World } from '../framework/support.ts';
import { artifact, CHANNEL, interchange, ordersMessage, parseWorld } from '../parse/support.ts';

export const SMALL = interchange([ordersMessage('1')]);
export const MANY = 1_200;
/** `planChunks` cuts it in three: 500, 500 and 200 messages. */
export const THREE_CHUNKS = interchange(
  Array.from({ length: MANY }, (_, i) => ordersMessage(`${i + 1}`)),
);

export const channel = (
  settings: Record<string, unknown> = {},
  over: Partial<CompiledChannel> = {},
): CompiledChannel => ({
  id: CHANNEL,
  code: 'in',
  name: 'In',
  direction: 'in',
  type: 'fake',
  settings: { folder: 'in', ...settings } as CompiledChannel['settings'],
  secretRef: 'channel/fake',
  timezone: 'UTC',
  archive: false,
  ...over,
});

export const incoming = (
  body: string | Uint8Array,
  name = 'orders.edi',
  over: Partial<IncomingFile> = {},
): IncomingFile => ({
  remoteId: `in/${name}`,
  name,
  open: async () => Readable.from([Buffer.from(body)]),
  ...over,
});

/** A run id per arrival: the same run and remote file is a re-run, not a second arrival. */
export const run = (n: number): string =>
  `01900000-0000-7000-8000-0000000001${`${n}`.padStart(2, '0')}`;

export interface ReceiveWorld extends World {
  /** Every object put, in order. */
  puts: string[];
  /** Every batch sent to the process queue, in order. */
  batches: DocumentJob[][];
}

export async function receiveWorld(): Promise<ReceiveWorld> {
  const world = await parseWorld();
  const puts: string[] = [];
  const batches: DocumentJob[][] = [];
  const { blobs, queue } = world.adapters;
  const put = blobs.put.bind(blobs);
  vi.spyOn(blobs, 'put').mockImplementation(async (key, body, meta) => {
    const ref = await put(key, body, meta);
    puts.push(key);
    return ref;
  });
  const send = queue.send.bind(queue);
  vi.spyOn(queue, 'send').mockImplementation(async (name, jobs, opts) => {
    await send(name, jobs, opts);
    batches.push(jobs.map(asDocumentJob));
  });
  return { ...world, puts, batches };
}

export async function receive(
  world: World,
  file: IncomingFile,
  {
    on = channel(),
    runId = RUN,
    deps = {},
    ...opts
  }: {
    on?: CompiledChannel;
    runId?: string;
    artifactId?: string;
    deps?: Partial<ReceiveDeps>;
  } = {},
): Promise<{ artifact: Artifact; duplicate: boolean }> {
  const sink = createReceiveSink({ ...world.deps, ...deps });
  const result = await sink.receive(TENANT, on, file, { runId, ...opts });
  return { artifact: await artifact(world, result.artifactId), duplicate: result.duplicate };
}

export const processHandler = (world: World) =>
  createQueueHandler('process', [createProcessStage()], world.deps);

/** Runs the process queue until it is quiet. */
export const drainProcess = (world: World): Promise<void> => drain(world, processHandler(world), 2);

export const chunkIds = (fileId: string): string[] =>
  [0, 1, 2].map((i) => childId(fileId, 'received', i));
