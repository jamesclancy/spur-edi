// Usage: pnpm test:e2e [playwright args]
// Builds the console in production mode, then runs Playwright against it with the WP-008 mock API
// (behind a recorder) and mock-oauth2-server in a Testcontainers container. Every port is random,
// since other builders run tests on the same machine. E2E_SKIP_BUILD=1 reuses the last build.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { GenericContainer, Wait } from 'testcontainers';
import { startRecordingApi } from './recorder.ts';

const web = fileURLToPath(new URL('..', import.meta.url));
const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
const oidcImage = /mock-oauth2-server:\n\s+image: (\S+)/.exec(compose)?.[1];
if (!oidcImage) throw new Error('docker/compose.yaml has no mock-oauth2-server image');

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: web, env, stdio: 'inherit' });
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)),
    );
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(url: string, timeoutMs = 60_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (
      await fetch(url).then(
        (r) => r.status < 500,
        () => false,
      )
    )
      return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${url} did not come up`);
}

if (process.env.E2E_SKIP_BUILD !== '1') {
  await run('pnpm', ['run', 'codegen']);
  await run('pnpm', ['exec', 'next', 'build'], { ...process.env, NODE_ENV: 'production' });
}

const oidc = await new GenericContainer(oidcImage)
  .withEnvironment({ SERVER_PORT: '8080', JSON_CONFIG_PATH: '/config/config.json' })
  .withCopyFilesToContainer([
    {
      source: fileURLToPath(
        new URL('../../../docker/mock-oauth2-server/config.json', import.meta.url),
      ),
      target: '/config/config.json',
    },
  ])
  .withExposedPorts(8080)
  .withWaitStrategy(Wait.forHttp('/spur-local/.well-known/openid-configuration', 8080))
  .start();
const api = await startRecordingApi(`${web}src/gql/persisted-documents.json`);
const port = await freePort();
const baseUrl = `http://127.0.0.1:${port}`;
let server: ChildProcess | undefined;
let exitCode = 1;
try {
  server = spawn(
    'pnpm',
    ['exec', 'next', 'start', '--port', String(port), '--hostname', '127.0.0.1'],
    {
      cwd: web,
      stdio: 'inherit',
      env: {
        ...process.env,
        NODE_ENV: 'production',
        APP_URL: baseUrl,
        SPUR_API_URL: `${api.url}/graphql`,
        // The mock API presigns payload URLs on this origin; the tests intercept them.
        SPUR_STORAGE_ORIGINS: 'https://payloads.mock.invalid',
        OIDC_ISSUER: `http://127.0.0.1:${oidc.getMappedPort(8080)}/spur-local`,
        // WP-603b AC8: configured like the Cognito app client (infra/cdk auth stack): a
        // confidential client with its scopes, code grant only; the callback and logout URLs
        // follow from APP_URL as they do on the console domain.
        OIDC_SCOPE: 'openid email profile',
        OIDC_CLIENT_SECRET: randomBytes(24).toString('hex'),
        SESSION_SECRET: randomBytes(32).toString('hex'),
        // mock-oauth2-server issues one-hour tokens; refreshing within 3,590 s of expiry makes any
        // token older than 10 s due for refresh, so AC3 can watch a refresh happen.
        SPUR_TOKEN_REFRESH_SECONDS: '3590',
      },
    },
  );
  await waitFor(`${baseUrl}/auth/login`);
  await run('pnpm', ['exec', 'playwright', 'test', ...process.argv.slice(2)], {
    ...process.env,
    E2E_BASE_URL: baseUrl,
    E2E_API_URL: api.url,
  });
  exitCode = 0;
} catch (error) {
  process.stderr.write(`${String(error)}\n`);
} finally {
  server?.kill('SIGTERM');
  api.server.close();
  await oidc.stop();
}
process.exit(exitCode);
