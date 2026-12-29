import { asDocumentJob, type DocumentJob } from '@spur/domain';
// Shared by the housekeeping tests: the real sweep's dependencies over a framework world, with a
// record of every job it sends.
import type { JobQueue, QueueName } from '@spur/ports';
import {
  createMetrics,
  type FlushSweepDeps,
  type HousekeepingDeps,
  type LeaseSweepDeps,
  type QueuedSweepDeps,
} from '../../src/index.ts';
import type { World } from '../framework/support.ts';

export interface Sent {
  queue: QueueName;
  job: DocumentJob;
  delaySeconds?: number;
}

/** A queue that records each job before handing it to the world's queue. */
export function recordingQueue(world: World, sent: Sent[]): JobQueue {
  return {
    async send(queue, jobs, opts) {
      for (const job of jobs) {
        sent.push({
          queue,
          job: asDocumentJob(job),
          ...(opts?.delaySeconds === undefined ? {} : opts),
        });
      }
      await world.adapters.queue.send(queue, jobs, opts);
    },
  };
}

export function sweepDeps(world: World, sent: Sent[] = []): LeaseSweepDeps {
  const { tracking } = world.adapters;
  return { tracking, queue: recordingQueue(world, sent), log: world.deps.log };
}

export function queuedDeps(world: World, sent: Sent[] = []): QueuedSweepDeps {
  const { tracking } = world.adapters;
  return { tracking, queue: recordingQueue(world, sent), log: world.deps.log };
}

export function flushDeps(world: World, sent: Sent[] = []): FlushSweepDeps {
  const { tracking } = world.adapters;
  return { tracking, queue: recordingQueue(world, sent), log: world.deps.log };
}

export function housekeepingDeps(
  world: World,
  sent: Sent[] = [],
  over: Partial<HousekeepingDeps> = {},
): HousekeepingDeps {
  const { tracking, clock } = world.adapters;
  return {
    tracking,
    queue: recordingQueue(world, sent),
    clock,
    metrics: createMetrics(world.deps.metrics, clock),
    log: world.deps.log,
    ...over,
  };
}
