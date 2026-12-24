// Usage: pnpm dev (or pnpm dev:lite), or `node apps/worker/src/local.ts` with SPUR_RUNTIME set.
// The local worker: every job queue, the schedules and the event sources in one process (WP-310).
import { startLocalWorker } from './local/index.ts';
import { stdoutLog } from './stdout.ts';

const worker = await startLocalWorker(process.env);
stdoutLog.info('worker.started', {
  runtime: worker.runtime.runtime,
  channels: worker.sources.channels.length,
});

let signals = 0;
const shutdown = (signal: string): void => {
  signals += 1;
  // A second signal does not wait for the jobs in flight.
  if (signals > 1) process.exit(130);
  stdoutLog.info('worker.stopping', { signal });
  worker.stop().then(
    () => {
      stdoutLog.info('worker.stopped', {});
      process.exit(0);
    },
    (error: unknown) => {
      stdoutLog.error('worker.stop_failed', { name: (error as Error).name });
      process.exit(1);
    },
  );
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
