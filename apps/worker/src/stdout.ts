import type { LogSink, MetricsSink } from '@spur/engine';

const line =
  (level: string) =>
  (message: string, data?: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify({ ...data, level, message })}\n`);
  };

/** JSON lines on stdout (REQ-CON-008). */
export const stdoutLog: LogSink = {
  info: line('info'),
  warn: line('warn'),
  error: line('error'),
};

export const stdoutMetrics: MetricsSink = (metric) => {
  process.stdout.write(`${metric}\n`);
};
