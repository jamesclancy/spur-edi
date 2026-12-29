import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STACK_SERVICES } from '../src/config.ts';
import { type RunOptions, stackState } from './diagnostics.ts';

/**
 * Boots an isolated copy of docker/compose.yaml under its own project name, on random
 * free host ports, so it never collides with a developer stack or another test run.
 * Needs Docker (or Podman through DOCKER_HOST) and pulled images; `pnpm test:int` runs it.
 */

const run = promisify(execFile);
const repoRoot = join(import.meta.dirname, '../../..');
const composeFile = join(repoRoot, 'docker/compose.yaml');
const cli = join(repoRoot, 'tools/stack-health/src/cli/stack-health.ts');
const G0_BUDGET_MS = 120_000;

const PORT_VARIABLES = [
  'SPUR_POSTGRES_PORT',
  'SPUR_DYNAMODB_PORT',
  'SPUR_OPENSEARCH_PORT',
  'SPUR_S3_PORT',
  'SPUR_ELASTICMQ_PORT',
  'SPUR_OIDC_PORT',
  'SPUR_MAILPIT_SMTP_PORT',
  'SPUR_MAILPIT_UI_PORT',
  'SPUR_GREENMAIL_IMAPS_PORT',
  'SPUR_GREENMAIL_POP3S_PORT',
  'SPUR_SFTP_PORT',
  'SPUR_FTP_PORT',
  // SPEC-Q-208: partner-simulator (WP-408) publishes a host port too.
  'SPUR_PARTNER_SIMULATOR_PORT',
];

const isFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });

/**
 * The lowest port the kernel hands out for outgoing connections. Ports are picked below it: a port
 * in that range can be free when checked and then taken by one of the connections `compose up`
 * makes while it pulls images, so that Docker cannot publish it (seen in CI in the same check of
 * tools/partner-simulator).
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

async function freePort(taken: Set<number>): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * (ephemeralLow() - 20_000));
    if (!taken.has(port) && (await isFree(port))) {
      taken.add(port);
      return port;
    }
  }
}

async function freeRange(size: number, taken: Set<number>): Promise<number> {
  for (;;) {
    const base = 20_000 + Math.floor(Math.random() * (ephemeralLow() - size - 20_000));
    const ports = Array.from({ length: size }, (_, i) => base + i);
    if (ports.some((p) => taken.has(p))) continue;
    if ((await Promise.all(ports.map(isFree))).every(Boolean)) {
      for (const p of ports) taken.add(p);
      return base;
    }
  }
}

/** The child gets no SPUR_* variables, so only the test env file decides ports. */
const childEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SPUR_')));

let dir: string;
let envFile: string;
let env: Record<string, string>;

/**
 * `--project-name` as well as the env file: a COMPOSE_PROJECT_NAME in the shell would otherwise win
 * over the env file and point `down --volumes` at a developer's stack.
 */
const composeWith = (args: string[], options: Partial<RunOptions> = {}) =>
  run(
    'docker',
    [
      'compose',
      '-f',
      composeFile,
      '--env-file',
      envFile,
      '--project-name',
      env.COMPOSE_PROJECT_NAME ?? '',
      ...args,
    ],
    { env: childEnv(), maxBuffer: 16 * 1024 * 1024, ...options },
  );
const compose = (...args: string[]) => composeWith(args);

async function health(
  timeoutSeconds: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(
      process.execPath,
      [cli, '--env-file', envFile, '--timeout', String(timeoutSeconds)],
      { env: childEnv() },
    );
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'spur-stack-it-'));
  envFile = join(dir, 'stack.env');
  const taken = new Set<number>();
  env = { COMPOSE_PROJECT_NAME: `spur-it-${randomBytes(4).toString('hex')}` };
  for (const name of PORT_VARIABLES) env[name] = String(await freePort(taken));
  const passive = await freeRange(10, taken);
  env.SPUR_FTP_PASSIVE_PORT_MIN = String(passive);
  env.SPUR_FTP_PASSIVE_PORT_MAX = String(passive + 9);
  writeFileSync(
    envFile,
    `${Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')}\n`,
  );
  await compose('down', '--volumes', '--remove-orphans');
});

afterAll(async () => {
  if (envFile) await compose('down', '--volumes', '--remove-orphans').catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('local stack', () => {
  it('AC1 G0 NFR-13 local stack healthy under 120s from no running containers', async () => {
    const start = performance.now();
    await compose('up', '--detach');
    const result = await health(120);
    const elapsed = performance.now() - start;
    expect(result.stderr, await stackState(result.stderr, composeWith)).toBe('');
    expect(result.code).toBe(0);
    for (const service of STACK_SERVICES) {
      expect(result.stdout).toMatch(new RegExp(`^ok +${service} +\\d+\\.\\ds$`, 'm'));
    }
    expect(elapsed).toBeLessThan(G0_BUDGET_MS);
  });

  it('AC4 the health probe found all eight queues with maxReceiveCount 5', async () => {
    // The elasticmq probe asserts both; a passing run above proves them. Rerun just that probe.
    const { stdout } = await run(
      process.execPath,
      [cli, '--env-file', envFile, '--timeout', '10', '--only', 'elasticmq'],
      { env: childEnv() },
    );
    expect(stdout).toMatch(/^ok +elasticmq/m);
  });

  it('AC5 REQ-DB-001 spur_app has rolbypassrls false and does not own the spur database', async () => {
    const client = new pg.Client({
      host: '127.0.0.1',
      port: Number(env.SPUR_POSTGRES_PORT),
      user: 'spur_app',
      password: 'dev-only-spur-app',
      database: 'spur',
    });
    await client.connect();
    try {
      const role = await client.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
        "select rolbypassrls, rolsuper from pg_roles where rolname = 'spur_app'",
      );
      expect(role.rows).toEqual([{ rolbypassrls: false, rolsuper: false }]);
      const owner = await client.query<{ owner: string }>(
        "select pg_get_userbyid(datdba) as owner from pg_database where datname = 'spur'",
      );
      expect(owner.rows).toEqual([{ owner: 'spur_owner' }]);
    } finally {
      await client.end();
    }
  });

  it('Q-119 a browser sign-in token carries aud spur-api, aud spur-web and the typed subject', async () => {
    // The console signs in with the authorization code flow and PKCE. The code exchange carries
    // no username, so the per-user mappings never match it; a grant_type mapping must.
    const issuer = `http://127.0.0.1:${env.SPUR_OIDC_PORT}/spur-local`;
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const redirectUri = 'http://localhost:3000/auth/callback';
    const subject = '00000000-0000-4000-8000-00000000a001';
    const authorize = new URL(`${issuer}/authorize`);
    for (const [k, v] of Object.entries({
      client_id: 'spur-web',
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: 'openid',
      state: 'state',
      nonce: 'nonce',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })) {
      authorize.searchParams.set(k, v);
    }
    const login = await fetch(authorize, {
      method: 'POST',
      body: new URLSearchParams({ username: subject, claims: '' }),
      redirect: 'manual',
    });
    const code = new URL(login.headers.get('location') ?? '').searchParams.get('code');
    expect(code).toBeTruthy();
    const token = await fetch(`${issuer}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code ?? '',
        redirect_uri: redirectUri,
        client_id: 'spur-web',
        code_verifier: verifier,
      }),
    });
    expect(token.status).toBe(200);
    const body = (await token.json()) as { access_token: string; id_token: string };
    const claims = (jwt: string) =>
      JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
        sub: string;
        aud: string | string[];
      };
    for (const jwt of [body.access_token, body.id_token]) {
      const { sub, aud } = claims(jwt);
      expect(sub).toBe(subject);
      expect([aud].flat()).toEqual(expect.arrayContaining(['spur-api', 'spur-web']));
    }
  });

  it('AC6 stack:health exits non-zero and names opensearch when it is stopped', async () => {
    await compose('stop', 'opensearch');
    const result = await health(5);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toMatch(/^FAIL +opensearch +unhealthy after/m);
    expect(result.stderr).toContain('unhealthy: opensearch');
    for (const service of STACK_SERVICES.filter((s) => s !== 'opensearch')) {
      expect(result.stdout).toMatch(new RegExp(`^ok +${service} `, 'm'));
    }
  });
});
