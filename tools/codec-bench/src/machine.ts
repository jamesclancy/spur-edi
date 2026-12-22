// The machine a run happened on, recorded in the JSON and the report (WP-113 AC4, AC8, Q-032).
import os from 'node:os';
import type { Machine } from './schema.ts';

/** This machine; `env` supplies the Lambda memory size when running on AWS Lambda. */
export function machineInfo(env: NodeJS.ProcessEnv = process.env): Machine {
  const lambda = Number(env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE);
  const [one = 0, five = 0, fifteen = 0] = os.loadavg();
  return {
    arch: os.arch(),
    platform: os.platform(),
    cpuModel: os.cpus()[0]?.model.trim() || 'unknown',
    cores: os.availableParallelism(),
    totalMemoryBytes: os.totalmem(),
    nodeVersion: process.version,
    loadAverage: [one, five, fifteen].map((n) => Math.round(n * 100) / 100),
    ...(Number.isInteger(lambda) && lambda > 0 ? { lambdaMemoryMb: lambda } : {}),
  };
}
