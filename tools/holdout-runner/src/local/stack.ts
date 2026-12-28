import { randomBytes } from 'node:crypto';
import type { ChannelHealth, StubMdnMode } from '@spur/channels';
import type { Clock, JobQueue } from '@spur/ports';
import { HeldSends, type Hold, OffsetClock } from '../clock.ts';
import type { Fetch } from './api.ts';
import { AS2_MDN_VARIABLE } from './child.ts';
import type { TenantWorker, WorkerArtifact, WorkerRun } from './target.ts';

// CR-037 section 4, decision point 4 (WP-314k): on the local target each scenario has its own
// job queues, its own API instance in the runner's process and its own worker in a child process,
// built from the same code as `pnpm dev` (REQ-ARC-005).

/** The four job queues of section 8, as the local stack names them. */
export const JOB_QUEUES = ['ingest', 'process', 'flush', 'deliver'] as const;
export type JobQueueName = (typeof JOB_QUEUES)[number];

const QUEUE_VARIABLES: Record<JobQueueName, string> = {
  ingest: 'SPUR_SQS_INGEST_URL',
  process: 'SPUR_SQS_PROCESS_URL',
  flush: 'SPUR_SQS_FLUSH_URL',
  deliver: 'SPUR_SQS_DELIVER_URL',
};

/** The prefix of every queue the runner creates; nothing else uses it. */
export const HOLDOUT_QUEUE_PREFIX = 'spur-holdout-';

/** The compose stack's ElasticMQ, as `packages/adapters-aws` defaults it. */
export const DEFAULT_SQS_ENDPOINT = 'http://127.0.0.1:9324';

/**
 * The CR-037 `{scenario}` token: unique to one scenario in one run, lower-case letters, digits and
 * `-`. A slug of the scenario's name, for people reading queue lists, and a random part.
 */
export function scenarioToken(
  name: string,
  random: string = randomBytes(4).toString('hex'),
): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/, '');
  return slug === '' ? random : `${slug}-${random}`;
}

/** `spur-holdout-<token>-<queue>`, within the SQS name limit of 80 with its `-dlq`. */
export function holdoutQueueName(token: string, queue: JobQueueName): string {
  return `${HOLDOUT_QUEUE_PREFIX}${token}-${queue}`;
}

export function queueUrl(endpoint: string, name: string): string {
  return new URL(`/000000000000/${name}`, endpoint).href;
}

/** The names the bootstrap creates for a scenario: each job queue and its dead-letter queue. */
export function holdoutQueueNames(token: string): string[] {
  return JOB_QUEUES.flatMap((q) => {
    const name = holdoutQueueName(token, q);
    return [name, `${name}-dlq`];
  });
}

/** The runner's environment with the scenario's four queue URLs (`SPUR_SQS_*_URL`). */
export function scenarioEnv(
  env: Record<string, string | undefined>,
  token: string,
): Record<string, string | undefined> {
  const endpoint = env.SPUR_SQS_ENDPOINT || DEFAULT_SQS_ENDPOINT;
  const queues = Object.fromEntries(
    JOB_QUEUES.map((q) => [QUEUE_VARIABLES[q], queueUrl(endpoint, holdoutQueueName(token, q))]),
  );
  return { ...env, ...queues };
}

/** One scenario's processes: its API instance and, once the tenant is configured, its worker. */
export interface ScenarioStack {
  /** The GraphQL endpoint of the scenario's API instance. */
  readonly apiUrl: string;
  /** The base URL of that instance: `http-in` drops go to `<apiBase>/inbound/...`. */
  readonly apiBase: string;
  /**
   * Starts the scenario's worker for its tenant; once per stack. While a `worker` fault has it
   * stopped, the returned worker reads artifacts through the scenario's API instance. Its reads
   * end when `reads.signal` aborts (WP-608j: the session's close).
   */
  startWorker(tenantId: string, reads?: { signal: AbortSignal }): Promise<TenantWorker>;
  /**
   * WP-314n `fault: worker`: `stopped` kills the worker at once, as a crash would; `running`
   * starts a new one for the tenant on the same queues. Both are idempotent.
   */
  setWorker?(state: 'stopped' | 'running'): Promise<void>;
  /**
   * WP-314n `mdn` fault: the MDN the AS2 stub of the scenario's worker reports for the next sends
   * of a connector; `undefined` gives the stub its normal answer back. Kept across restarts.
   */
  setAs2Mdn?(connectorId: string, mode: StubMdnMode | undefined): Promise<void>;
  /**
   * Moves the scenario's clock forward (WP-314o): the API's at once, then the worker's, then
   * sends every held send the move reached. Resolves once they are sent. Absent on a stack
   * without clock control (the shared stack of tests).
   */
  advanceClock?(seconds: number): Promise<void>;
  /** Runs the worker's 15-minute housekeeping pass now and waits for it (WP-314o). */
  housekeeping?(): Promise<void>;
  /** Stops the worker, then the API, then deletes the queues. Safe to call again. */
  close(): Promise<void>;
}

/** What an API instance runs on (WP-314o): the scenario's clock and its queue wrapper. */
export interface ApiControl {
  clock: Clock;
  /** Wraps the instance's queue, so its delayed sends are held on the scenario clock. */
  queue(inner: JobQueue): JobQueue;
}

/** What a worker starts with (WP-314o): the clock's advance so far, and the holder of sends. */
export interface WorkerControl {
  clockOffsetMs: number;
  hold: Hold;
}

export type StackOpener = (token: string) => Promise<ScenarioStack>;

/** A running API instance on a loopback port. */
export interface ApiInstance {
  /** For example http://127.0.0.1:41234 (no trailing slash). */
  base: string;
  close(): Promise<void>;
  /**
   * A tenant's artifacts through the instance's stores, while its worker is stopped (WP-314n);
   * with `events`, each with its events (WP-314h).
   */
  artifacts?(tenantId: string, read?: { events?: boolean }): Promise<WorkerArtifact[]>;
  /** A tenant's runs through the instance's stores, while its worker is stopped (WP-314h). */
  runs?(tenantId: string): Promise<WorkerRun[]>;
  /** Channel health through the instance's stores, while its worker is stopped (WP-314h). */
  channelHealth?(
    tenantId: string,
    channelIds: readonly string[],
  ): Promise<Record<string, ChannelHealth>>;
}

/** The parts a stack is built from; tests pass fakes. */
export interface StackParts {
  startApi(env: Record<string, string | undefined>, control: ApiControl): Promise<ApiInstance>;
  startWorker(
    env: Record<string, string | undefined>,
    tenantId: string,
    control: WorkerControl,
  ): Promise<TenantWorker>;
  deleteQueues(names: readonly string[]): Promise<void>;
  /** A cleanup step that failed; the stack carries on with the next one. */
  warn?(event: string, fields: Record<string, unknown>): void;
}

/**
 * Opens scenario stacks on `env` (the runner's environment): the queue set of the token, an API
 * instance on it (whose adapter bootstrap creates the queues) and, on request, the worker. On any
 * failure while opening, what was started is stopped and the queues are deleted again.
 */
export function stackOpener(
  env: Record<string, string | undefined>,
  parts: StackParts,
): StackOpener {
  return async (token) => {
    const own = scenarioEnv(env, token);
    const names = holdoutQueueNames(token);
    // WP-314o: this scenario's clock and held sends, in no other scenario's stack (section 4).
    const clock = new OffsetClock();
    const held = new HeldSends(clock, {
      warn: (event, fields) => parts.warn?.(event, { token, ...fields }),
    });
    let api: ApiInstance;
    try {
      api = await parts.startApi(own, { clock, queue: (inner) => held.wrap(inner) });
    } catch (error) {
      held.close();
      // The bootstrap may have created some queues before the API failed.
      await parts.deleteQueues(names).catch(() => {});
      throw error;
    }
    let tenant: string | undefined;
    /** The running worker; undefined before the start, and while a fault has it stopped. */
    let worker: TenantWorker | undefined;
    let closing: Promise<void> | undefined;
    /** Worker starts, kills and MDN changes, one at a time and in order (WP-314n). */
    let queue: Promise<unknown> = Promise.resolve();
    const serial = <T>(work: () => Promise<T>): Promise<T> => {
      const run = queue.then(work, work);
      queue = run.catch(() => {});
      return run;
    };
    const mdn: Record<string, StubMdnMode> = {};
    const launch = async (tenantId: string): Promise<void> => {
      const env =
        Object.keys(mdn).length === 0 ? own : { ...own, [AS2_MDN_VARIABLE]: JSON.stringify(mdn) };
      // WP-314o: a restarted worker starts on the clock as far as it has moved, and hands its
      // delayed sends to this stack's holder, which a kill leaves alone.
      worker = await parts.startWorker(env, tenantId, {
        clockOffsetMs: clock.offsetMs,
        hold: (queue, jobs, delaySeconds) => held.hold(queue, jobs, delaySeconds),
      });
    };
    const step = async (event: string, run: () => Promise<void>) => {
      try {
        await run();
      } catch (error) {
        parts.warn?.(event, { token, error: error instanceof Error ? error.name : 'unknown' });
      }
    };
    const noRead = (what: string) => new Error(`the scenario worker cannot read ${what}`);
    const refuseClosed = () => new Error('the scenario stack is closed');
    return {
      apiUrl: `${api.base}/graphql`,
      apiBase: api.base,
      async startWorker(tenantId) {
        if (closing !== undefined) throw refuseClosed();
        if (tenant !== undefined) throw new Error('the scenario worker has started already');
        tenant = tenantId;
        await serial(() => launch(tenantId));
        const stopped = () => Promise.reject(new Error('the scenario worker is stopped'));
        const own: Pick<TenantWorker, 'stop' | 'artifacts' | 'runs' | 'channelHealth'> = {
          stop: () =>
            serial(async () => {
              const running = worker;
              worker = undefined;
              await running?.stop();
            }),
          artifacts: (...args: Parameters<TenantWorker['artifacts']>) => {
            if (worker !== undefined) return worker.artifacts(...args);
            if (api.artifacts !== undefined) return api.artifacts(tenantId, ...args);
            return stopped();
          },
          // WP-314h: runs and channel health read through the API's stores while a fault has the
          // worker stopped, as artifacts do.
          runs: () => {
            if (worker !== undefined) return worker.runs?.() ?? Promise.reject(noRead('runs'));
            if (api.runs !== undefined) return api.runs(tenantId);
            return stopped();
          },
          channelHealth: (ids) => {
            if (worker !== undefined) {
              return worker.channelHealth?.(ids) ?? Promise.reject(noRead('channel health'));
            }
            if (api.channelHealth !== undefined) return api.channelHealth(tenantId, ids);
            return stopped();
          },
        };
        // The handle outlives restarts (WP-314n), so every other member of the worker (reads other
        // packages add to TenantWorker, such as runs or channel health) is forwarded to whichever
        // worker runs now: a new member needs no change here. While the worker is stopped, such
        // a call is refused rather than answered from a dead process.
        return new Proxy(own as TenantWorker, {
          get(target, prop, receiver) {
            if (prop in target) return Reflect.get(target, prop, receiver);
            // Not a thenable, so awaiting the handle never calls into the worker.
            if (prop === 'then' || typeof prop === 'symbol') return undefined;
            const current = worker as (TenantWorker & Record<PropertyKey, unknown>) | undefined;
            const value = current?.[prop];
            if (typeof value === 'function') return value.bind(current);
            if (value !== undefined || current !== undefined) return value;
            return () => Promise.reject(new Error('the scenario worker is stopped'));
          },
        });
      },
      setWorker(state) {
        return serial(async () => {
          if (closing !== undefined) throw refuseClosed();
          if (tenant === undefined) throw new Error('the scenario worker has not started');
          if (state === 'running') {
            if (worker === undefined) await launch(tenant);
            return;
          }
          const running = worker;
          worker = undefined;
          if (running === undefined) return;
          if (running.kill === undefined) throw new Error('the scenario worker cannot be killed');
          await running.kill();
        });
      },
      setAs2Mdn(connectorId, mode) {
        return serial(async () => {
          if (mode === undefined) delete mdn[connectorId];
          else mdn[connectorId] = mode;
          if (worker === undefined) return;
          if (worker.setAs2Mdn === undefined)
            throw new Error('the scenario worker has no AS2 stub');
          await worker.setAs2Mdn({ ...mdn });
        });
      },
      async advanceClock(seconds) {
        if (closing !== undefined) throw refuseClosed();
        clock.advance(seconds);
        // A worker starting meanwhile starts with the new offset.
        await serial(async () => {
          if (worker === undefined) return;
          if (worker.setClockOffset === undefined) throw new Error('the worker has no clock');
          await worker.setClockOffset(clock.offsetMs);
        });
        await held.release();
      },
      housekeeping() {
        return serial(async () => {
          if (closing !== undefined) throw refuseClosed();
          if (tenant === undefined) throw new Error('the scenario worker has not started');
          if (worker === undefined) throw new Error('the scenario worker is stopped');
          if (worker.housekeeping === undefined) throw new Error('the worker has no housekeeping');
          await worker.housekeeping();
        });
      },
      close() {
        closing ??= (async () => {
          // A worker still starting is stopped once it has.
          await serial(async () => {
            const running = worker;
            worker = undefined;
            if (running !== undefined)
              await step('holdout.worker_stop_failed', () => running.stop());
          });
          held.close();
          await step('holdout.api_stop_failed', () => api.close());
          await step('holdout.queue_delete_failed', () => parts.deleteQueues(names));
        })();
        return closing;
      },
    };
  };
}

// --- queues through the SQS JSON protocol ------------------------------------------------------
// The runner may not import the AWS SDK (AGENTS.md), and the bootstrap of packages/adapters-aws
// only creates queues; ElasticMQ answers the SQS JSON protocol without a signature. SPEC-Q-420.

async function sqsCall(
  fetchFn: Fetch,
  endpoint: string,
  action: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetchFn(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-amz-json-1.0',
      'x-amz-target': `AmazonSQS.${action}`,
    },
    body: JSON.stringify(body),
  });
  const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body: parsed };
}

const missingQueue = (body: Record<string, unknown>) =>
  /QueueDoesNotExist|NonExistentQueue/.test(String(body.__type ?? body.code ?? ''));

/** Deletes and lists the runner's queues on the compose stack's ElasticMQ. */
export function sqsQueues(endpoint: string = DEFAULT_SQS_ENDPOINT, fetchFn: Fetch = fetch) {
  return {
    /** Deletes each queue; one that does not exist is skipped. Throws after trying them all. */
    async delete(names: readonly string[]): Promise<void> {
      const failed: string[] = [];
      for (const name of names) {
        const result = await sqsCall(fetchFn, endpoint, 'DeleteQueue', {
          QueueUrl: queueUrl(endpoint, name),
        }).catch(() => undefined);
        if (result === undefined) failed.push(name);
        else if (result.status >= 300 && !missingQueue(result.body)) failed.push(name);
      }
      if (failed.length > 0) throw new Error(`deleting ${failed.length} queue(s) failed`);
    },
    /** The names of the queues whose name starts with `prefix`. */
    async list(prefix: string = HOLDOUT_QUEUE_PREFIX): Promise<string[]> {
      const result = await sqsCall(fetchFn, endpoint, 'ListQueues', { QueueNamePrefix: prefix });
      if (result.status >= 300) throw new Error(`listing queues failed (HTTP ${result.status})`);
      const urls = Array.isArray(result.body.QueueUrls) ? result.body.QueueUrls : [];
      return urls.map((u) => String(u).split('/').at(-1) ?? '').sort();
    },
  };
}
