import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { closeOnInterrupt } from '../src/cli.ts';
import { spawnWorker, type WorkerLogLine } from '../src/local/child.ts';
import {
  type ApiInstance,
  holdoutQueueName,
  holdoutQueueNames,
  scenarioEnv,
  scenarioToken,
  sqsQueues,
  stackOpener,
} from '../src/local/stack.ts';
import type { TenantWorker } from '../src/local/target.ts';
import { loadScenarios } from '../src/manifest.ts';
import { exclusiveGate, runScenarios } from '../src/runner.ts';
import { fakeTarget, tempRoot, writeScenario } from './helpers.ts';

const FAKE_CHILD = new URL('./fixtures/worker-child/fake-child.ts', import.meta.url);
const alive = (pid: number | undefined) => {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('queue naming (WP-314k deliverable 1, CR-037 section 4)', () => {
  it('WP-314k AC1 each scenario gets a token and a spur-holdout-<token>-<queue> set in its environment', () => {
    expect(scenarioToken('Orders To JSON!', 'ab12cd34')).toBe('orders-to-json-ab12cd34');
    expect(scenarioToken('***', 'ab12cd34')).toBe('ab12cd34');
    const long = scenarioToken(`${'x'.repeat(29)}-yyyy`);
    expect(long).toMatch(/^x{29}-[0-9a-f]{8}$/);
    expect(scenarioToken('a')).not.toBe(scenarioToken('a'));
    // SQS names: at most 80 characters, with the dead-letter suffix too.
    for (const name of holdoutQueueNames(scenarioToken('z'.repeat(200)))) {
      expect(name.length).toBeLessThanOrEqual(80);
      expect(name).toMatch(/^spur-holdout-[a-z0-9-]+$/);
    }
    expect(holdoutQueueNames('t1')).toEqual([
      'spur-holdout-t1-ingest',
      'spur-holdout-t1-ingest-dlq',
      'spur-holdout-t1-process',
      'spur-holdout-t1-process-dlq',
      'spur-holdout-t1-flush',
      'spur-holdout-t1-flush-dlq',
      'spur-holdout-t1-deliver',
      'spur-holdout-t1-deliver-dlq',
    ]);
    const env = scenarioEnv(
      {
        SPUR_SQS_ENDPOINT: 'http://sqs:9324',
        SPUR_SQS_INGEST_URL: 'http://x/spur-local-ingest',
        A: '1',
      },
      't1',
    );
    expect(env).toEqual({
      A: '1',
      SPUR_SQS_ENDPOINT: 'http://sqs:9324',
      SPUR_SQS_INGEST_URL: 'http://sqs:9324/000000000000/spur-holdout-t1-ingest',
      SPUR_SQS_PROCESS_URL: 'http://sqs:9324/000000000000/spur-holdout-t1-process',
      SPUR_SQS_FLUSH_URL: 'http://sqs:9324/000000000000/spur-holdout-t1-flush',
      SPUR_SQS_DELIVER_URL: 'http://sqs:9324/000000000000/spur-holdout-t1-deliver',
    });
    expect(scenarioEnv({}, 't2').SPUR_SQS_DELIVER_URL).toBe(
      `http://127.0.0.1:9324/000000000000/${holdoutQueueName('t2', 'deliver')}`,
    );
  });
});

/** Fake parts that record the order of starts and stops. */
function fakeParts(over: { apiFails?: boolean; workerStopFails?: boolean } = {}) {
  const events: string[] = [];
  const envs: Record<string, string | undefined>[] = [];
  const warnings: string[] = [];
  return {
    events,
    envs,
    warnings,
    parts: {
      async startApi(env: Record<string, string | undefined>): Promise<ApiInstance> {
        envs.push(env);
        events.push('api start');
        if (over.apiFails) throw new Error('no ElasticMQ');
        return { base: 'http://127.0.0.1:4100', close: async () => void events.push('api stop') };
      },
      async startWorker(
        env: Record<string, string | undefined>,
        tenantId: string,
      ): Promise<TenantWorker> {
        envs.push(env);
        events.push(`worker start ${tenantId}`);
        return {
          stop: async () => {
            events.push('worker stop');
            if (over.workerStopFails) throw new Error('stuck');
          },
          artifacts: async () => [],
        };
      },
      async deleteQueues(names: readonly string[]) {
        events.push(`delete ${names.length}`);
      },
      warn: (event: string) => void warnings.push(event),
    },
  };
}

describe('scenario stacks (WP-314k deliverables 2 to 4)', () => {
  it('WP-314k AC1 AC4 API first, worker on request, and on close the worker, the API, then the queues', async () => {
    const fake = fakeParts();
    const open = stackOpener({ SPUR_SQS_ENDPOINT: 'http://sqs:9324' }, fake.parts);
    const stack = await open('tok');
    expect(stack.apiUrl).toBe('http://127.0.0.1:4100/graphql');
    expect(stack.apiBase).toBe('http://127.0.0.1:4100');
    await stack.startWorker('tenant-1');
    await expect(stack.startWorker('tenant-1')).rejects.toThrow('started already');
    await stack.close();
    await stack.close();
    expect(fake.events).toEqual([
      'api start',
      'worker start tenant-1',
      'worker stop',
      'api stop',
      'delete 8',
    ]);
    // API and worker run on the same, scenario-own queues.
    expect(fake.envs[0]).toEqual(fake.envs[1]);
    expect(fake.envs[0]?.SPUR_SQS_FLUSH_URL).toBe(
      'http://sqs:9324/000000000000/spur-holdout-tok-flush',
    );
    await expect(stack.startWorker('tenant-1')).rejects.toThrow('closed');
  });

  it('WP-314k AC4 a stack whose API fails deletes its queues; a failing cleanup step does not skip the next', async () => {
    const failing = fakeParts({ apiFails: true });
    await expect(stackOpener({}, failing.parts)('tok')).rejects.toThrow('no ElasticMQ');
    expect(failing.events).toEqual(['api start', 'delete 8']);

    const stuck = fakeParts({ workerStopFails: true });
    const stack = await stackOpener({}, stuck.parts)('tok');
    await stack.startWorker('t');
    await stack.close();
    expect(stuck.events).toEqual([
      'api start',
      'worker start t',
      'worker stop',
      'api stop',
      'delete 8',
    ]);
    expect(stuck.warnings).toEqual(['holdout.worker_stop_failed']);

    // Closed without a worker: API and queues only.
    const bare = fakeParts();
    await (await stackOpener({}, bare.parts)('tok')).close();
    expect(bare.events).toEqual(['api start', 'api stop', 'delete 8']);
  });
});

describe('queues on ElasticMQ through the SQS JSON protocol (SPEC-Q-420)', () => {
  it('WP-314k AC4 deletes each queue, skips missing ones, lists by prefix and reports failures', async () => {
    const calls: { target: string | null; body: unknown }[] = [];
    const fetchFn = async (_url: string, init?: RequestInit): Promise<Response> => {
      const target = new Headers(init?.headers).get('x-amz-target');
      const body = JSON.parse(String(init?.body)) as { QueueUrl?: string };
      calls.push({ target, body });
      if (target === 'AmazonSQS.ListQueues') {
        return Response.json({
          QueueUrls: [
            'http://s/000000000000/spur-holdout-b',
            'http://s/000000000000/spur-holdout-a',
          ],
        });
      }
      if (body.QueueUrl?.endsWith('missing')) {
        return Response.json({ __type: 'com.amazonaws.sqs#QueueDoesNotExist' }, { status: 400 });
      }
      if (body.QueueUrl?.endsWith('broken')) return new Response('nope', { status: 500 });
      if (body.QueueUrl?.endsWith('down')) throw new Error('ECONNREFUSED');
      return Response.json({});
    };
    const queues = sqsQueues('http://s:9324', fetchFn);
    await queues.delete(['q1', 'missing']);
    expect(calls).toEqual([
      { target: 'AmazonSQS.DeleteQueue', body: { QueueUrl: 'http://s:9324/000000000000/q1' } },
      { target: 'AmazonSQS.DeleteQueue', body: { QueueUrl: 'http://s:9324/000000000000/missing' } },
    ]);
    await expect(queues.delete(['broken', 'down', 'q2'])).rejects.toThrow(
      'deleting 2 queue(s) failed',
    );
    expect(calls.at(-1)?.body).toEqual({ QueueUrl: 'http://s:9324/000000000000/q2' });
    expect(await queues.list()).toEqual(['spur-holdout-a', 'spur-holdout-b']);
    expect(calls.at(-1)?.body).toEqual({ QueueNamePrefix: 'spur-holdout-' });
    const down = sqsQueues('http://s:9324', async () => new Response('', { status: 503 }));
    await expect(down.list()).rejects.toThrow('HTTP 503');
  });
});

describe('the worker child process (WP-314k deliverable 3)', () => {
  it('WP-314k AC1 AC4 a child worker starts with the scenario environment, answers artifact reads, logs lines and is gone after stop', async () => {
    const lines: WorkerLogLine[] = [];
    const worker = await spawnWorker(
      { ...process.env, SPUR_SQS_INGEST_URL: 'http://sqs/q-ingest' },
      'tenant-1',
      { script: FAKE_CHILD, onLog: (l) => lines.push(l) },
    );
    expect(alive(worker.pid)).toBe(true);
    const artifacts = await worker.artifacts();
    expect(artifacts).toEqual([{ id: 'a1', tenantId: 'tenant-1', createdAt: new Date(0) }]);
    await worker.stop();
    await worker.stop();
    expect(alive(worker.pid)).toBe(false);
    await expect(worker.artifacts()).rejects.toThrow('exited');
    expect(lines).toEqual(
      expect.arrayContaining([
        { level: 'info', event: 'worker.started', tenantId: 'tenant-1' },
        { level: 'warn', event: 'worker.env', tenantId: 'tenant-1', queue: 'http://sqs/q-ingest' },
      ]),
    );
  });

  it('WP-314k AC4 a worker that fails, hangs at start or ignores stop leaves no process behind', async () => {
    await expect(spawnWorker(process.env, 'fail', { script: FAKE_CHILD })).rejects.toThrow(
      'did not start: SpurError',
    );
    await expect(
      spawnWorker(process.env, 'hang', { script: FAKE_CHILD, startTimeoutMs: 300 }),
    ).rejects.toThrow('did not start in time');
    const stubborn = await spawnWorker(process.env, 'stubborn', {
      script: FAKE_CHILD,
      stopTimeoutMs: 200,
    });
    await stubborn.stop();
    expect(alive(stubborn.pid)).toBe(false);
    const broken = await spawnWorker(process.env, 'broken', { script: FAKE_CHILD });
    await expect(broken.artifacts()).rejects.toThrow('reading artifacts failed: TypeError');
    await broken.stop();
  });
});

describe('exclusive scenarios (WP-314k deliverable, CR-037 section 4)', () => {
  it('WP-314k AC5 an exclusive scenario never overlaps another with --concurrency 4', async () => {
    const root = await tempRoot();
    const names = ['a', 'b', 'x', 'c', 'd', 'y', 'e'];
    for (const name of names) {
      await writeScenario(root, name, {
        format: 2,
        ...(name === 'x' || name === 'y' ? { exclusive: true } : {}),
        inbound: [{ channel: 'in', file: 'inbound/orders.edi', name: `${name}.edi` }],
        expect: {},
      });
    }
    const inner = fakeTarget(() => {});
    const running = new Set<string>();
    const overlaps: string[] = [];
    let most = 0;
    const target = {
      ...inner,
      async open(setup: Parameters<typeof inner.open>[0]) {
        const session = await inner.open(setup);
        running.add(setup.name);
        most = Math.max(most, running.size);
        if (running.size > 1 && [...running].some((n) => n === 'x' || n === 'y')) {
          overlaps.push([...running].sort().join(','));
        }
        await new Promise((r) => setTimeout(r, 20));
        return {
          ...session,
          close: async () => {
            running.delete(setup.name);
            await session.close();
          },
        };
      },
    };
    const results = await runScenarios(target, await loadScenarios(root), 4, {
      pollMs: 1,
      sleep: () => new Promise((r) => setTimeout(r, 1)),
    });
    expect(results.map((r) => [r.name, r.symptoms])).toEqual(names.sort().map((n) => [n, []]));
    expect(overlaps).toEqual([]);
    // The others still ran side by side.
    expect(most).toBeGreaterThan(1);
  });

  it('WP-314k AC5 the gate: an exclusive waits for running ones, and blocks new starts while it waits and runs', async () => {
    const gate = exclusiveGate();
    const order: string[] = [];
    const releaseA = await gate.enter(false);
    const x = gate.enter(true).then((r) => {
      order.push('x');
      return r;
    });
    const b = gate.enter(false).then((r) => {
      order.push('b');
      return r;
    });
    const y = gate.enter(true).then((r) => {
      order.push('y');
      return r;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual([]);
    releaseA();
    releaseA();
    const releaseX = await x;
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual(['x']);
    releaseX();
    const releaseY = await y;
    expect(order).toEqual(['x', 'y']);
    releaseY();
    (await b)();
    expect(order).toEqual(['x', 'y', 'b']);
  });
});

describe('Ctrl-C (WP-314k AC4)', () => {
  it('WP-314k AC4 an interrupt closes the target, then exits 130; a second one exits at once', async () => {
    const signals = new EventEmitter();
    const events: string[] = [];
    let finish!: () => void;
    closeOnInterrupt(
      signals,
      () =>
        new Promise<void>((resolve) => {
          events.push('close');
          finish = resolve;
        }),
      (code) => void events.push(`exit ${code}`),
    );
    signals.emit('SIGINT');
    expect(events).toEqual(['close']);
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual(['close', 'exit 130']);

    const again = new EventEmitter();
    const codes: number[] = [];
    closeOnInterrupt(
      again,
      () => new Promise<void>(() => {}),
      (code) => void codes.push(code),
    );
    again.emit('SIGINT');
    again.emit('SIGINT');
    expect(codes).toEqual([130]);
  });
});
