// The staging chaos levers of WP-608b (deliverable 2, Q-705): only levers outside product code,
// each a scripted step a person with credentials runs (Q-690). `--dry-run` prints the calls a lever
// would make and makes none. Output names resources and counts, never payload or secrets.
import { createHash } from 'node:crypto';
import type { ChaosAws } from '@spur/adapters-aws/chaos';
import { loadFile } from '../files.ts';
import type { LoadTarget } from '../targets/types.ts';

export type ChaosEnv = 'test' | 'staging';

/** The job functions a throttle may set to zero (the CDK names them `spur-<env>-<name>`). */
export const THROTTLE_FUNCTIONS = [
  'poll-channel',
  'job-ingest',
  'job-process',
  'job-flush',
  'job-deliver',
] as const;

/** The job queues whose DLQ a redrive moves back (`spur-<env>-<queue>-dlq`). */
export const REDRIVE_QUEUES = ['ingest', 'process', 'flush', 'deliver'] as const;

export interface LeverIo {
  out(text: string): void;
  /** Waits `ms`, or less when `signal` aborts; an abort cancels the timer. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /**
   * Calls `onInterrupt` on SIGINT or SIGTERM until the returned function is called, so a throttle
   * restores the function's concurrency before the process ends.
   */
  onInterrupt(onInterrupt: () => void): () => void;
}

export interface ThrottlePlan {
  env: ChaosEnv;
  fn: (typeof THROTTLE_FUNCTIONS)[number];
  seconds: number;
}

export const functionName = (env: ChaosEnv, fn: string): string => `spur-${env}-${fn}`;

/** A refusal; the command exits 2 with its message. */
export class LeverRefused extends Error {}

/**
 * Sets the function's reserved concurrency to 0 for `seconds`, then puts back the value it had:
 * the same number, or none (`DeleteFunctionConcurrency`). A failed set, a failed wait or an
 * interrupt restores too, and a failed restore prints the command to restore by hand (Q-705).
 */
export async function throttle(
  plan: ThrottlePlan,
  aws: ChaosAws | undefined,
  io: LeverIo,
): Promise<void> {
  const name = functionName(plan.env, plan.fn);
  if (aws === undefined) {
    io.out(
      [
        `lambda GetFunctionConcurrency FunctionName=${name}`,
        `lambda PutFunctionConcurrency FunctionName=${name} ReservedConcurrentExecutions=0`,
        `wait ${plan.seconds} s`,
        `lambda PutFunctionConcurrency FunctionName=${name} ReservedConcurrentExecutions=<value read>` +
          ` (DeleteFunctionConcurrency FunctionName=${name} when none was set)`,
        '',
      ].join('\n'),
    );
    return;
  }
  const configured = await aws.getReservedConcurrency(name);
  if (configured === 0) {
    // A throttle that was never restored: restoring "the configured value" would keep it at 0.
    throw new LeverRefused(
      `${name} already has reserved concurrency 0; restore its configured value before throttling`,
    );
  }
  io.out(`${name}: reserved concurrency ${configured ?? 'none'}\n`);
  const abort = new AbortController();
  let restoring = false;
  // Installed until the restore has finished: a second interrupt during the restore is reported
  // and otherwise ignored, so it cannot end the process with the function left at 0.
  const dispose = io.onInterrupt(() => {
    if (restoring) io.out(`${name}: restoring its reserved concurrency, please wait\n`);
    abort.abort();
  });
  // The restore runs whatever happened before it: a failed set, a failed wait or an interrupt.
  let failure: { error: unknown } | undefined;
  try {
    await aws.putReservedConcurrency(name, 0);
    io.out(`${name}: reserved concurrency 0 for ${plan.seconds} s\n`);
    await io.sleep(plan.seconds * 1000, abort.signal);
  } catch (error) {
    failure = { error };
  }
  restoring = true;
  try {
    if (configured === undefined) await aws.deleteReservedConcurrency(name);
    else await aws.putReservedConcurrency(name, configured);
    io.out(`${name}: reserved concurrency restored to ${configured ?? 'none'}\n`);
  } catch (error) {
    io.out(
      `${name}: THE RESTORE FAILED; restore it by hand now:\n  ${restoreCommand(name, configured)}\n`,
    );
    throw error;
  } finally {
    dispose();
  }
  if (failure !== undefined) throw failure.error;
}

/** The AWS CLI command that puts back what a throttle read. */
export const restoreCommand = (name: string, configured: number | undefined): string =>
  configured === undefined
    ? `aws lambda delete-function-concurrency --function-name ${name}`
    : `aws lambda put-function-concurrency --function-name ${name} --reserved-concurrent-executions ${configured}`;

export interface RedrivePlan {
  env: ChaosEnv;
  queue: (typeof REDRIVE_QUEUES)[number];
  region: string;
  account: string;
}

/** The DLQ and its source queue as ARNs: the names are the CDK's (WP-602). */
export function redriveArns(p: RedrivePlan): { source: string; destination: string } {
  const partition = p.region.startsWith('cn-') ? 'aws-cn' : 'aws';
  const arn = (name: string) => `arn:${partition}:sqs:${p.region}:${p.account}:${name}`;
  const queue = `spur-${p.env}-${p.queue}`;
  return { source: arn(`${queue}-dlq`), destination: arn(queue) };
}

/** Moves the queue's DLQ messages back to the queue (SQS `StartMessageMoveTask`). */
export async function redrive(
  plan: RedrivePlan,
  aws: ChaosAws | undefined,
  io: Pick<LeverIo, 'out'>,
): Promise<void> {
  const { source, destination } = redriveArns(plan);
  if (aws === undefined) {
    io.out(`sqs StartMessageMoveTask SourceArn=${source} DestinationArn=${destination}\n`);
    return;
  }
  const handle = await aws.startMessageMove(source, destination);
  io.out(`redrive started from ${source} (task ${handle ?? 'unknown'})\n`);
}

/**
 * Starts the partner simulator's chaos persona, whose `slow-sftp` scenario is the slow partner
 * (section 17 "Digital twins"), through its service's `POST /runs`.
 */
export async function slowPartner(
  plan: { simUrl: string; seed: string },
  run: typeof fetch | undefined,
  io: Pick<LeverIo, 'out'>,
): Promise<boolean> {
  const url = new URL('/runs', plan.simUrl).toString();
  const body = JSON.stringify({ personas: ['chaos'], seed: plan.seed });
  if (run === undefined) {
    io.out(`POST ${url} ${body}\n`);
    return true;
  }
  const response = await run(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  io.out(`partner simulator: chaos persona run answered HTTP ${response.status}\n`);
  return response.status === 200;
}

/** Sends one synthetic file twice on a channel (NFR-09, REQ-CH-003). */
export async function duplicateFile(
  plan: { channel: string; seed: string; lines: number },
  target: LoadTarget | undefined,
  io: Pick<LeverIo, 'out'>,
): Promise<void> {
  const file = loadFile(plan.seed, 0, 1, plan.lines);
  const digest = createHash('sha256').update(file.bytes).digest('hex');
  for (const copy of [1, 2]) {
    const what = `${file.name} (${file.bytes.length} bytes, sha256 ${digest}), copy ${copy} of 2`;
    if (target === undefined) {
      io.out(`send ${plan.channel} ${what}\n`);
      continue;
    }
    await target.send(file.name, file.bytes);
    io.out(`sent ${plan.channel} ${what}\n`);
  }
}
