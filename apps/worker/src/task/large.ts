// Entry point of the `large` Fargate task (CR-044); WP-709b runs it from an EventBridge Pipe with
// the message body as SPUR_JOB. Locally the worker process consumes `large` itself.
import { stdoutLog } from '../stdout.ts';
import { runLargeTask } from './run.ts';

const code = await runLargeTask(process.env);
process.exitCode = code;
// Open sockets or timers must not keep a finished task (and its bill) running.
setTimeout(() => {
  stdoutLog.warn('task.exit_forced', { code });
  process.exit(code);
}, 10_000).unref();
