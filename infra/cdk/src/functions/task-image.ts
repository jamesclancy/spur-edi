import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import { ContainerImage } from 'aws-cdk-lib/aws-ecs';
import { bundleEntry, type FunctionEntry, REPO_ROOT } from './bundle.ts';

/** The `large` task's entry (CR-044, WP-709): one job from `SPUR_JOB`, then exit. */
export const LARGE_TASK_ENTRY: FunctionEntry = {
  path: 'apps/worker/src/task/large.ts',
  scriptSandbox: true,
  compiles: false,
};

/** The task image's Dockerfile, relative to the repository root. Its context is the bundle. */
export const TASK_DOCKERFILE = 'apps/worker/Dockerfile';

/** Makes a task's container image from its entry: the bundle and Dockerfile, or a stub in tests. */
export type TaskImageFactory = (entry: FunctionEntry) => ContainerImage;

/**
 * The image's build context: the entry's esbuild bundle, the same one a Lambda function gets
 * (`dist/index.js`, the sandbox files), with `apps/worker/Dockerfile` beside it.
 */
export function taskImageDir(entry: FunctionEntry, outRoot?: string): string {
  const dir = bundleEntry(entry, outRoot ?? mkdtempSync(join(tmpdir(), 'spur-task-')));
  copyFileSync(join(REPO_ROOT, TASK_DOCKERFILE), join(dir, 'Dockerfile'));
  return dir;
}

/** One build context per entry and process. */
const contexts = new Map<string, string>();

/** The real task image: built for arm64 (Graviton Fargate) from the bundle at deploy time. */
export const bundledTaskImage: TaskImageFactory = (entry) => {
  let dir = contexts.get(entry.path);
  if (dir === undefined) {
    dir = taskImageDir(entry);
    contexts.set(entry.path, dir);
  }
  return ContainerImage.fromAsset(dir, { platform: Platform.LINUX_ARM64 });
};

/** Deletes the build contexts made in this process, after synth copied them into the assembly. */
export function removeTaskImageDirs(): void {
  for (const dir of contexts.values()) rmSync(dir, { recursive: true, force: true });
  contexts.clear();
}

/** The task's program: the bundle's entry, as the Dockerfile's CMD runs it. */
export const LARGE_TASK_PROGRAM: readonly string[] = ['node', 'dist/index.js'];

/**
 * ECS runs an init process as PID 1 in the task's container (`initProcessEnabled`, #386 review).
 * Without it, busybox `timeout` execs the program in its own process, so node is PID 1, and the
 * kernel drops a SIGTERM sent to a namespace's init that has no handler: the task never stops.
 */
export const LARGE_TASK_INIT_PROCESS = true;

/**
 * How long after the SIGTERM `timeout` sends SIGKILL, for a program that handles or ignores
 * SIGTERM and does not exit. Inside the config's lease margin (`LARGE_TASK_LEASE_MARGIN_SECONDS`).
 */
export const LARGE_TASK_KILL_AFTER_SECONDS = 60;

/**
 * The task definition's command: `program` under busybox `timeout`, which sends SIGTERM after
 * `timeoutSeconds`, then SIGKILL, so the task stops inside its job's lease (#346 review).
 */
export function largeTaskCommand(
  timeoutSeconds: number,
  program: readonly string[] = LARGE_TASK_PROGRAM,
): string[] {
  return [
    'timeout',
    '-s',
    'TERM',
    '-k',
    String(LARGE_TASK_KILL_AFTER_SECONDS),
    String(timeoutSeconds),
    ...program,
  ];
}
