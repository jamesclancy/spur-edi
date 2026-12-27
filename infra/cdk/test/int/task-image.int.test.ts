import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GenericContainer, getContainerRuntimeClient } from 'testcontainers';
import { afterAll, describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../src/functions/bundle.ts';
import {
  LARGE_TASK_ENTRY,
  LARGE_TASK_INIT_PROCESS,
  largeTaskCommand,
  TASK_DOCKERFILE,
  taskImageDir,
} from '../../src/functions/task-image.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A job text that must never reach the log (it stands in for payload-bearing input). */
const SECRET_TEXT = 'b709b-not-for-logs';

/** Builds the task image from the real bundle once; removed after the file. */
let imageName: string | undefined;
async function taskImage(): Promise<string> {
  if (imageName !== undefined) return imageName;
  const dir = mkdtempSync(join(tmpdir(), 'b709b-image-'));
  dirs.push(dir);
  taskImageDir(LARGE_TASK_ENTRY, dir);
  expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(
    readFileSync(join(REPO_ROOT, TASK_DOCKERFILE), 'utf8'),
  );
  // The host's platform: the CDK app builds linux/arm64, which would need emulation here.
  const name = `spur-b709b-large:int-${process.pid}`;
  await GenericContainer.fromDockerfile(dir).build(name, { deleteOnExit: false });
  imageName = name;
  return name;
}
afterAll(async () => {
  if (imageName === undefined) return;
  const client = await getContainerRuntimeClient();
  await client.container.dockerode.getImage(imageName).remove({ force: true });
});

/**
 * Runs the image as the task definition does (its command, and an init process as PID 1 when
 * `initProcessEnabled` is set), and resolves to the exit code and the log, or `undefined` as the
 * code when the container is still running after `waitSeconds` (it is then killed).
 */
async function runTask(
  cmd: string[],
  env: string[],
  waitSeconds: number,
): Promise<{ code: number | undefined; logs: string; user: string; seconds: number }> {
  const client = await getContainerRuntimeClient();
  const container = await client.container.create({
    Image: await taskImage(),
    Cmd: cmd,
    Env: env,
    HostConfig: { Init: LARGE_TASK_INIT_PROCESS },
  });
  try {
    const started = Date.now();
    await client.container.start(container);
    let timer: NodeJS.Timeout | undefined;
    const code = await Promise.race([
      (container.wait() as Promise<{ StatusCode: number }>).then((r) => r.StatusCode),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), waitSeconds * 1000);
      }),
    ]);
    clearTimeout(timer);
    const seconds = (Date.now() - started) / 1000;
    const logs = (await container.logs({ stdout: true, stderr: true, follow: false })).toString(
      'utf8',
    );
    const info = await client.container.inspect(container);
    return { code, logs, user: info.Config.User, seconds };
  } finally {
    // Forced, so a container still running after a failed stop check never stays behind.
    await container.remove({ force: true, v: true });
  }
}

describe('WP-709b the large task image', () => {
  it('WP-709b test plan the image builds from the bundle and the entry exits 2 on an invalid SPUR_JOB, logging no input (WP-709 AC7)', async () => {
    // The command the task definition runs (workers stack), with a short timeout.
    const run = await runTask(
      largeTaskCommand(120),
      ['SPUR_RUNTIME=aws', `SPUR_JOB={"text":"${SECRET_TEXT}"`],
      120,
    );
    expect(run.code).toBe(2);
    expect(run.logs).toContain('task.job_invalid');
    expect(run.logs).toContain('CONFIG_INVALID');
    expect(run.logs).not.toContain(SECRET_TEXT);
    // The entry runs as the image's unprivileged user.
    expect(run.user).toBe('node');
  });

  it('WP-709b #386 review the task stops at its timeout even when its process never exits', async () => {
    // A process with no SIGTERM handler that never ends, under the task definition's wrapper.
    const run = await runTask(
      largeTaskCommand(3, ['node', '-e', 'setInterval(() => {}, 1000)']),
      [],
      45,
    );
    expect([124, 143]).toContain(run.code);
    expect(run.seconds).toBeLessThan(40);
  });
});
