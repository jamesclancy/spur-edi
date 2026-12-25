// The console server of one scenario (WP-314m): `next start` of the built web app on a free
// loopback port, whose API is the scenario's own instance (WP-314k), so a journey's actions put
// jobs only on the queues the scenario's worker reads. apps/web reads SPUR_API_URL and the OIDC
// settings at first use (src/server/env.ts), so they are set when the server starts.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { SetupError } from '../target.ts';
import { readManifest, startBridge } from './bridge.ts';

/** The local stack's OIDC issuer, as apps/api and apps/web default it. */
export const DEFAULT_OIDC_ISSUER = 'http://localhost:8080/spur-local';

/** The folder of the web app (`@spur/web`, a dependency of the runner). */
export function webAppDir(): string {
  const require = createRequire(import.meta.url);
  return dirname(require.resolve('@spur/web/package.json'));
}

/** The persisted-document manifest of the web build (REQ-API-006). */
export function webManifest(dir: string = webAppDir()): string {
  return join(dir, 'src', 'gql', 'persisted-documents.json');
}

/** A free TCP port on the loopback address. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export interface ConsoleServer {
  /** For example http://127.0.0.1:41234. */
  base: string;
  close(): Promise<void>;
}

export interface ConsoleServerOptions {
  /** The scenario API's GraphQL endpoint. */
  apiUrl: string;
  /** The runner's environment: SPUR_OIDC_ISSUER, SPUR_S3_ENDPOINT and PATH are read from it. */
  env: Record<string, string | undefined>;
  /** The web app folder; default `@spur/web`'s. */
  dir?: string;
  /** How long the server may take to answer. Default 90 s. */
  startMs?: number;
}

/** The environment `next start` gets: nothing of the runner's but what the console needs. */
export function consoleEnv(
  options: Pick<ConsoleServerOptions, 'apiUrl' | 'env'>,
  port: number,
): Record<string, string> {
  const { env } = options;
  const base = `http://127.0.0.1:${port}`;
  return {
    PATH: env.PATH ?? '',
    ...(env.HOME === undefined ? {} : { HOME: env.HOME }),
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    APP_URL: base,
    SPUR_API_URL: options.apiUrl,
    OIDC_ISSUER: env.SPUR_OIDC_ISSUER || DEFAULT_OIDC_ISSUER,
    // A secret per server: a production build refuses to start without one.
    SESSION_SECRET: randomBytes(32).toString('hex'),
    ...(env.SPUR_S3_ENDPOINT ? { SPUR_S3_ENDPOINT: env.SPUR_S3_ENDPOINT } : {}),
  };
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  await exited;
  clearTimeout(timer);
}

/**
 * Starts the built console against the scenario's API. A SetupError when the app is not built or
 * does not answer in time; its output is never printed (it may carry ids).
 */
export async function startConsoleServer(options: ConsoleServerOptions): Promise<ConsoleServer> {
  const dir = options.dir ?? webAppDir();
  if (!existsSync(join(dir, '.next', 'BUILD_ID'))) {
    throw new SetupError(
      'the web console is not built (pnpm turbo run build --filter=@spur/holdout-runner^...)',
    );
  }
  const next = createRequire(join(dir, 'package.json')).resolve('next/dist/bin/next');
  let documents: ReadonlyMap<string, string>;
  try {
    documents = await readManifest(webManifest(dir));
  } catch {
    throw new SetupError('the web console build has no persisted-document manifest');
  }
  // SPEC-Q-581: the console calls the scenario's API through the document bridge.
  const bridge = await startBridge(options.apiUrl, documents);
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [next, 'start', '--port', String(port), '--hostname', '127.0.0.1'],
    { cwd: dir, env: consoleEnv({ ...options, apiUrl: bridge.url }, port), stdio: 'ignore' },
  );
  const stopAll = async () => {
    await stop(child);
    await bridge.close();
  };
  const base = `http://127.0.0.1:${port}`;
  const deadline = performance.now() + (options.startMs ?? 90_000);
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      await bridge.close();
      throw new SetupError('the console server exited while starting');
    }
    const up = await fetch(`${base}/auth/login`, { redirect: 'manual' }).then(
      (r) => r.status < 500,
      () => false,
    );
    if (up) break;
    if (performance.now() >= deadline) {
      await stopAll();
      throw new SetupError('the console server did not start in time');
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  let closing: Promise<void> | undefined;
  return {
    base,
    close() {
      closing ??= stopAll();
      return closing;
    },
  };
}
