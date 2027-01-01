import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RunOptions, stackState } from '../../stack-health/test/diagnostics.ts';
import { type ChaosConfig, loadPersona } from '../src/config.ts';
import { invoicD96a } from '../src/documents.ts';
import { DEV_ONLY_SFTP_HOST_KEYS } from '../src/env.ts';
import { SeededRandom } from '../src/random.ts';
import { runReportSchema } from '../src/report.ts';
import { connectSftpFolder } from '../src/sftp.ts';

// AC7: `docker compose up` starts partner-simulator healthy with the rest of the stack, and
// `pnpm stack:health` passes. An isolated copy of docker/compose.yaml runs under its own project
// name on random free host ports, so it never collides with a developer stack or another run.

const run = promisify(execFile);
const repo = join(import.meta.dirname, '../../..');
const composeFile = join(repo, 'docker/compose.yaml');
const healthCli = join(repo, 'tools/stack-health/src/cli/stack-health.ts');

const isFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });

/**
 * The lowest port the kernel hands out for outgoing connections. Ports are picked below it: a port
 * in that range can be free when checked and then taken by one of the connections `compose up`
 * makes while it pulls images, and Docker then fails to publish it ("address already in use", seen
 * twice in CI for the FTP ports).
 */
function ephemeralLow(): number {
  try {
    const low = Number(
      readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').split(/\s+/)[0],
    );
    return Number.isInteger(low) && low > 21_000 ? low : 32_768;
  } catch {
    return 32_768;
  }
}

async function freeRange(size: number, taken: Set<number>): Promise<number> {
  const span = ephemeralLow() - size - 20_000;
  for (;;) {
    const base = 20_000 + Math.floor(Math.random() * span);
    const ports = Array.from({ length: size }, (_, i) => base + i);
    if (ports.some((p) => taken.has(p))) continue;
    if ((await Promise.all(ports.map(isFree))).every(Boolean)) {
      for (const p of ports) taken.add(p);
      return base;
    }
  }
}

/** Only the test env file decides ports and folders. */
const childEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SPUR_')));

let dir = '';
let envFile = '';
const env: Record<string, string> = {};

const composeWith = (args: string[], options: Partial<RunOptions> = {}) =>
  run('docker', ['compose', '-f', composeFile, '--env-file', envFile, ...args], {
    env: childEnv(),
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
const compose = (...args: string[]) => composeWith(args);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'spur-sim-stack-'));
  envFile = join(dir, 'stack.env');
  const taken = new Set<number>();
  env.COMPOSE_PROJECT_NAME = `spur-sim-it-${randomBytes(4).toString('hex')}`;
  env.SPUR_AS2_STUB_DIR = join(dir, 'as2-stub');
  // Every host port variable in .env.example, so a new one is never left on its default.
  const names = readFileSync(join(repo, 'docker/.env.example'), 'utf8')
    .split('\n')
    .map((l) => /^(SPUR_[A-Z0-9_]*PORT[A-Z0-9_]*)=/.exec(l)?.[1])
    .filter((n): n is string => n !== undefined && !n.startsWith('SPUR_FTP_PASSIVE'));
  for (const name of names) env[name] = String(await freeRange(1, taken));
  const passive = await freeRange(10, taken);
  env.SPUR_FTP_PASSIVE_PORT_MIN = String(passive);
  env.SPUR_FTP_PASSIVE_PORT_MAX = String(passive + 9);
  writeFileSync(
    envFile,
    `${Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')}\n`,
  );
});

afterAll(async () => {
  if (envFile) await compose('down', '--volumes', '--remove-orphans').catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function simulatorHealth(deadline: number): Promise<unknown> {
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${env.SPUR_PARTNER_SIMULATOR_PORT}/health`);
      if (res.ok) return res.json();
    } catch {
      // Not up yet.
    }
    if (performance.now() > deadline) throw new Error('partner-simulator not healthy in time');
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('partner-simulator in the local stack (AC7)', () => {
  // Pulling the images, building partner-simulator and waiting for health take about 60 s in CI,
  // but once ran past the 120 s default while the test's own health waits allow 180 s each.
  it('AC7 docker compose up starts partner-simulator healthy and stack:health passes', async () => {
    await compose('up', '--detach');
    const health = await run(
      process.execPath,
      [healthCli, '--env-file', envFile, '--timeout', '180'],
      {
        env: childEnv(),
      },
    ).catch((error: { stdout?: string; stderr?: string }) => ({
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? 'failed',
    }));
    // WP-853b: on failure, print compose's view of the unhealthy services, as stack-health does.
    expect(health.stderr, await stackState(health.stderr, composeWith)).toBe('');
    expect(await simulatorHealth(performance.now() + 180_000)).toEqual({ status: 'ok' });
    // Compose's own health check agrees.
    for (let i = 0; i < 60; i += 1) {
      const { stdout } = await compose(
        'ps',
        '--format',
        '{{.Service}} {{.Health}}',
        'partner-simulator',
      );
      if (stdout.includes('partner-simulator healthy')) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('compose never reported partner-simulator healthy');
  }, 300_000);

  it('AC1 AC5 the service runs Chaos Partner against the SFTP twin in the stack', async () => {
    // Something from Spur to acknowledge, as the worker would deliver it.
    const sftp = await connectSftpFolder({
      host: '127.0.0.1',
      port: Number(env.SPUR_SFTP_PORT),
      username: 'spur',
      password: 'dev-only-sftp',
      hostKeys: DEV_ONLY_SFTP_HOST_KEYS,
    });
    const invoice = invoicD96a(
      new SeededRandom('stack'),
      { id: 'SPUR', qualifier: 'ZZ' },
      { id: 'CHAOS', qualifier: 'ZZ' },
    );
    await sftp.put('upload/chaos/out', invoice.name, Buffer.from(invoice.text));
    const res = await fetch(`http://127.0.0.1:${env.SPUR_PARTNER_SIMULATOR_PORT}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personas: ['chaos'], seed: 'stack-1' }),
    });
    expect(res.status).toBe(200);
    const report = runReportSchema.parse(await res.json());
    expect(report.personas[0]?.scenarios.map((s) => [s.scenario, s.mismatches])).toEqual(
      (loadPersona('chaos') as ChaosConfig).scenarios.map((s) => [s, []]),
    );
    const uploaded = await sftp.list('upload/chaos/in');
    await sftp.close();
    expect(uploaded.some((n) => n.startsWith('chaos-contrl-late-'))).toBe(true);
    expect(uploaded.some((n) => n.startsWith('chaos-flaky-'))).toBe(true);
  });
});
