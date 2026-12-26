// The `large` task entry (CR-044): one job from SPUR_JOB, run with the stage handlers, then exit.
import { SpurError } from '@spur/domain';
import type { StageDefinition } from '@spur/engine';
import { describe, expect, it } from 'vitest';
import { runLargeTask, TASK_EXIT } from '../src/task/run.ts';
import { createWorker } from '../src/worker.ts';
import {
  artifactIds,
  channelRegistry,
  RUN,
  recordingLog,
  seededAdapters,
  TENANT,
} from './support.ts';

const SECRET = 'secret-payload-text';
const job = (artifactId = artifactIds[0] as string) => ({
  tenantId: TENANT,
  artifactId,
  stage: 'received',
  attempt: 0,
  runId: RUN,
  traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
});

const ok: StageDefinition = { queue: 'process', stage: 'received', run: async () => ({}) };

async function setup(stages: StageDefinition[] = [ok]) {
  const adapters = await seededAdapters();
  const { log, lines } = recordingLog();
  const worker = createWorker(adapters, { channels: channelRegistry(), log, stages });
  return { adapters, worker, log, lines };
}

describe('the large task entry (CR-044)', () => {
  it('REQ-ENG-003 CR-044 AC6 exits 0 after a successful job, and a duplicate run finds no lease and exits 0', async () => {
    const { adapters, worker, log, lines } = await setup();
    const env = { SPUR_JOB: JSON.stringify(job()) };
    expect(await runLargeTask(env, { worker, log })).toBe(0);
    expect((await adapters.tracking.getArtifact(TENANT, job().artifactId))?.status).toBe('ok');

    expect(await runLargeTask(env, { worker, log })).toBe(0);
    expect(lines.filter((l) => l.message === 'job.duplicate')).toHaveLength(1);
    expect(lines.filter((l) => l.message === 'task.done')).toMatchObject([
      { level: 'info', queue: 'large' },
      { level: 'info', queue: 'large' },
    ]);
  });

  it('CR-044 AC6 exits 1 after a failure the queue should retry', async () => {
    const unreachable: StageDefinition = {
      ...ok,
      run: async () => {
        throw new SpurError('CHANNEL_UNREACHABLE', 'down');
      },
    };
    const { worker, log, lines } = await setup([unreachable]);
    const code = await runLargeTask({ SPUR_JOB: JSON.stringify(job()) }, { worker, log });
    expect(code).toBe(1);
    expect(lines.find((l) => l.message === 'task.failed')).toMatchObject({ level: 'error' });
  });

  it('CR-044 AC6 exits 1 when the handler rejects', async () => {
    const { log } = recordingLog();
    const worker = {
      large: async () => {
        throw new Error(SECRET);
      },
    };
    const lines: string[] = [];
    const capture = {
      info: (m: string, d?: object) => void lines.push(JSON.stringify({ m, d })),
      warn: log.warn,
      error: (m: string, d?: object) => void lines.push(JSON.stringify({ m, d })),
    };
    expect(await runLargeTask({ SPUR_JOB: JSON.stringify(job()) }, { worker, log: capture })).toBe(
      1,
    );
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('CR-044 without a worker the task builds the container for SPUR_RUNTIME', async () => {
    const { log, lines } = recordingLog();
    const env = { SPUR_RUNTIME: 'memory', SPUR_JOB: JSON.stringify(job()) };
    // The new memory set holds no artifact, so the job finds no lease: held elsewhere, exit 0.
    expect(await runLargeTask(env, { log })).toBe(0);
    expect(lines.filter((l) => l.message === 'job.duplicate')).toMatchObject([{ queue: 'large' }]);
    expect(await runLargeTask({ ...env, SPUR_RUNTIME: 'cloud' }, { log })).toBe(2);
    expect(await runLargeTask({ ...env, SPUR_RUNTIME: undefined }, { log })).toBe(2);
  });

  it('CR-044 the exit codes are 0 done, 1 retry, 2 invalid', () => {
    expect(TASK_EXIT).toEqual({ ok: 0, failed: 1, invalid: 2 });
  });

  it('CR-044 the receive count comes from SPUR_JOB_RECEIVE_COUNT, default 1', async () => {
    const counts: number[] = [];
    const worker = {
      large: async (batch: { receiveCount: number }[]) => {
        counts.push(...batch.map((b) => b.receiveCount));
        return [];
      },
    };
    const { log } = recordingLog();
    const SPUR_JOB = JSON.stringify(job());
    await runLargeTask({ SPUR_JOB }, { worker, log });
    await runLargeTask({ SPUR_JOB, SPUR_JOB_RECEIVE_COUNT: '4' }, { worker, log });
    expect(counts).toEqual([1, 4]);
    expect(await runLargeTask({ SPUR_JOB, SPUR_JOB_RECEIVE_COUNT: 'x' }, { worker, log })).toBe(2);
  });

  it.each([
    ['missing', undefined],
    ['not JSON', `{${SECRET}`],
    ['not a job', JSON.stringify({ ...job(), tenantId: SECRET })],
    ['an unknown key', JSON.stringify({ ...job(), payload: SECRET })],
  ])(
    'CR-044 AC7 an invalid SPUR_JOB (%s) exits 2 with CONFIG_INVALID and no payload in the log',
    async (_name, SPUR_JOB) => {
      const { worker, log, lines } = await setup();
      let ran = false;
      const watched = {
        large: async (...args: Parameters<typeof worker.large>) => {
          ran = true;
          return worker.large(...args);
        },
      };
      const code = await runLargeTask({ SPUR_JOB }, { worker: watched, log });
      expect(code).toBe(2);
      expect(ran).toBe(false);
      const task = lines.filter((l) => l.message.startsWith('task.'));
      expect(task).toMatchObject([
        { level: 'error', message: 'task.job_invalid', code: 'CONFIG_INVALID' },
      ]);
      expect(JSON.stringify(lines)).not.toContain(SECRET);
    },
  );
});
