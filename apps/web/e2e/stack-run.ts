// Usage: pnpm test:e2e:stack [playwright args]
// Runs the section 17 end-to-end journeys (e2e/journeys) with Playwright against `pnpm dev`: the
// real API, worker and web console on the compose stack, signing in through mock-oauth2-server.
// It starts the same steps and processes as apps/worker/src/cli/dev.ts, with that script's
// environment (devEnvironment), but runs `migrate up`: dev.ts calls `migrate` without a command,
// which exits 2 (follow-up recorded in WP-512's PR).
//
// By default it starts its own isolated copy: a unique Compose project on random free host ports,
// the API and console on random ports, and demo folders and blobs in a temporary directory, so
// it never collides with a developer stack or another builder. It stops everything afterwards.
// E2E_STACK_PROJECT_PREFIX changes the Compose project's prefix (default spur-e2e).
// E2E_STACK_URL=http://localhost:3000 runs the journeys against a `pnpm dev` that is already up
// instead (E2E_STACK_DEMO_DIR then names its demo folder, default .data/demo).
// E2E_STACK_KEEP=1 leaves the started stack running and prints its URLs; E2E_STACK_LOG=<file>
// appends the stack's output to that file as well. E2E_STACK_CONFIG names another Playwright config
// to run, such as the landing capture's (WP-1002); E2E_POSTGRES_PORT tells it the stack's database.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { devEnvironment } from '../../worker/src/local/dev-env.ts';

const web = fileURLToPath(new URL('..', import.meta.url));
const repo = fileURLToPath(new URL('../../..', import.meta.url));
const exec = promisify(execFile);
const args = process.argv.slice(2);

const isFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });

/**
 * Host ports a developer's own `pnpm dev` or console preview may hold even while they are free at
 * the moment of the check: never handed out, so a restart of that stack never meets ours.
 */
const RESERVED: readonly (readonly [number, number])[] = [[42_400, 42_999]];
const reserved = (port: number) => RESERVED.some(([lo, hi]) => port >= lo && port <= hi);

/** `size` consecutive free ports not yet handed out. */
async function freeRange(size: number, taken: Set<number>): Promise<number> {
  for (;;) {
    const base = 20_000 + Math.floor(Math.random() * 40_000);
    const ports = Array.from({ length: size }, (_, i) => base + i);
    if (ports.some((p) => taken.has(p) || reserved(p))) continue;
    if ((await Promise.all(ports.map(isFree))).every(Boolean)) {
      for (const p of ports) taken.add(p);
      return base;
    }
  }
}

async function waitFor(url: string, timeoutMs: number, child?: ChildProcess): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (child && child.exitCode !== null)
      throw new Error(`${url}: its process exited ${child.exitCode}`);
    const up = await fetch(url, { redirect: 'manual' }).then(
      (r) => r.status < 500,
      () => false,
    );
    if (up) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${url} did not come up in ${timeoutMs / 1000} s`);
}

function playwright(env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(
      'pnpm',
      [
        'exec',
        'playwright',
        'test',
        '--config',
        process.env.E2E_STACK_CONFIG ?? 'playwright.stack.config.ts',
        ...args,
      ],
      { cwd: web, env, stdio: 'inherit' },
    );
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

if (process.env.E2E_STACK_URL) {
  const code = await playwright({
    ...process.env,
    E2E_BASE_URL: process.env.E2E_STACK_URL,
    E2E_DEMO_DIR: process.env.E2E_STACK_DEMO_DIR ?? join(repo, '.data', 'demo'),
    E2E_MAILPIT_URL:
      process.env.E2E_MAILPIT_URL ??
      `http://127.0.0.1:${process.env.SPUR_MAILPIT_UI_PORT ?? '8025'}`,
  });
  process.exit(code);
}

const dir = mkdtempSync(join(tmpdir(), 'spur-e2e-stack-'));
const taken = new Set<number>();
const env: Record<string, string> = {
  COMPOSE_PROJECT_NAME: `${process.env.E2E_STACK_PROJECT_PREFIX ?? 'spur-e2e'}-${randomBytes(4).toString('hex')}`,
  SPUR_AS2_STUB_DIR: join(dir, 'as2-stub'),
  SPUR_DEMO_DIR: join(dir, 'demo'),
  SPUR_BLOB_DIR: join(dir, 'blobs'),
};
// Every host port variable in .env.example, so a new one is never left on its default.
const names = readFileSync(join(repo, 'docker/.env.example'), 'utf8')
  .split('\n')
  .map((l) => /^(SPUR_[A-Z0-9_]*PORT[A-Z0-9_]*)=/.exec(l)?.[1])
  .filter((n): n is string => n !== undefined && !n.startsWith('SPUR_FTP_PASSIVE'));
for (const name of names) env[name] = String(await freeRange(1, taken));
const passive = await freeRange(10, taken);
env.SPUR_FTP_PASSIVE_PORT_MIN = String(passive);
env.SPUR_FTP_PASSIVE_PORT_MAX = String(passive + 9);
const apiPort = await freeRange(1, taken);
const webPort = await freeRange(1, taken);
const issuer = `http://localhost:${env.SPUR_OIDC_PORT}/spur-local`;
Object.assign(env, {
  PORT: String(apiPort),
  SPUR_WEB_PORT: String(webPort),
  APP_URL: `http://localhost:${webPort}`,
  // WP-805: invitation emails link to this run's console.
  SPUR_CONSOLE_URL: `http://localhost:${webPort}`,
  SPUR_API_URL: `http://127.0.0.1:${apiPort}/graphql`,
  SPUR_OIDC_ISSUER: issuer,
  OIDC_ISSUER: issuer,
});
// Only this run's settings decide ports and folders, not the developer's shell.
const base = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('SPUR_') && k !== 'PORT'),
);
const devEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'development',
  ...devEnvironment('full', repo, { ...base, ...env }),
};
const log: string[] = [];
// E2E_STACK_LOG=<file> also appends every line of the stack's output to that file.
const logFile = process.env.E2E_STACK_LOG;
const keep = (name: string) => (chunk: Buffer) => {
  log.push(`[${name}] ${chunk.toString('utf8')}`);
  if (logFile) appendFileSync(logFile, `[${name}] ${chunk.toString('utf8')}`);
  if (log.length > 400) log.shift();
};

/** One setup step of `pnpm dev`, output kept for the failure report. */
function step(command: string, stepArgs: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(`> ${[command, ...stepArgs].join(' ')}\n`);
    const child = spawn(command, stepArgs, {
      cwd: repo,
      env: devEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', keep(command));
    child.stderr?.on('data', keep(command));
    child.on('error', reject);
    child.on('exit', (exit) =>
      exit === 0 ? resolve() : reject(new Error(`${command} ${stepArgs.join(' ')} exited ${exit}`)),
    );
  });
}

const children: ChildProcess[] = [];

async function stop(): Promise<void> {
  // Each process leads its own group, so `pnpm … run dev` takes `next dev` down with it.
  const signal = (sig: NodeJS.Signals) => {
    for (const child of children) {
      if (child.pid === undefined) continue;
      try {
        process.kill(-child.pid, sig);
      } catch {
        // Already gone.
      }
    }
  };
  signal('SIGTERM');
  await new Promise((r) => setTimeout(r, 3000));
  signal('SIGKILL');
  await exec(
    'docker',
    ['compose', '-f', join(repo, 'docker/compose.yaml'), 'down', '--volumes', '--remove-orphans'],
    { cwd: repo, env: devEnv },
  ).catch((error: unknown) => process.stderr.write(`compose down failed: ${String(error)}\n`));
  rmSync(dir, { recursive: true, force: true });
}

async function startDev(): Promise<void> {
  await step('pnpm', ['stack:up']);
  await step('pnpm', ['stack:health']);
  await step('pnpm', [
    'exec',
    'turbo',
    'run',
    'build',
    '--filter=@spur/api^...',
    '--filter=@spur/worker^...',
    '--filter=@spur/web^...',
    '--output-logs=errors-only',
  ]);
  await step('pnpm', ['--filter', '@spur/db', 'migrate', 'up']);
  await step('pnpm', ['--filter', '@spur/db', 'seed']);
  await step('node', ['apps/worker/src/cli/dev-seed.ts']);
  await step('pnpm', ['--filter', '@spur/web', 'run', 'codegen']);
  const processes: [string, string, string[]][] = [
    ['api', 'node', ['apps/api/src/local.ts']],
    ['worker', 'node', ['apps/worker/src/local.ts']],
    ['web', 'pnpm', ['--filter', '@spur/web', 'run', 'dev']],
  ];
  for (const [name, command, processArgs] of processes) {
    const child = spawn(command, processArgs, {
      cwd: repo,
      env: devEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    child.stdout?.on('data', keep(name));
    child.stderr?.on('data', keep(name));
    children.push(child);
  }
}

let code = 1;
try {
  process.stdout.write(`Starting pnpm dev as ${env.COMPOSE_PROJECT_NAME} …\n`);
  await startDev();
  const [api, , webChild] = children;
  await waitFor(`http://127.0.0.1:${apiPort}/healthz`, 5 * 60_000, api);
  await waitFor(`http://localhost:${webPort}/auth/login`, 5 * 60_000, webChild);
  if (process.env.E2E_STACK_KEEP === '1') {
    process.stdout.write(
      `Stack up: console http://localhost:${webPort}, API http://127.0.0.1:${apiPort}/graphql, ` +
        `demo folder ${env.SPUR_DEMO_DIR}. Ctrl+C stops it.\n`,
    );
    await new Promise<void>((resolve) => {
      process.on('SIGINT', resolve);
      process.on('SIGTERM', resolve);
    });
    code = 0;
  } else {
    code = await playwright({
      ...process.env,
      E2E_BASE_URL: `http://localhost:${webPort}`,
      E2E_DEMO_DIR: env.SPUR_DEMO_DIR,
      E2E_MAILPIT_URL: `http://127.0.0.1:${env.SPUR_MAILPIT_UI_PORT}`,
      E2E_POSTGRES_PORT: env.SPUR_POSTGRES_PORT,
    });
    // A failed journey is often a server error the browser only sees as "Internal error".
    if (code !== 0) process.stderr.write(`--- pnpm dev output (last lines) ---\n${log.join('')}\n`);
  }
} catch (error) {
  process.stderr.write(`${String(error)}\n--- pnpm dev output (last lines) ---\n${log.join('')}\n`);
} finally {
  await stop();
}
process.exit(code);
