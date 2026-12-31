import { constants, existsSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createAwsS3ClientFactory, parseLocalStackEnv } from '@spur/adapters-aws';
import { createDbClient } from '@spur/db';
import type { LogSink } from '@spur/engine';
import { z } from 'zod';
import type { TargetName } from '../cli.ts';
import { webManifest } from '../console/server.ts';
import { UsageError } from '../manifest.ts';
import type { Target } from '../target.ts';
import { s3ArchiveStore } from './archives.ts';
import { type ChildWorker, spawnWorker, type WorkerLogLine } from './child.ts';
import { isLocalEndpoint } from './endpoint.ts';
import { spurMcpManifest } from './mcp-server.ts';
import {
  type ApiControl,
  type ApiInstance,
  DEFAULT_SQS_ENDPOINT,
  type StackParts,
  sqsQueues,
  stackOpener,
  type WorkerControl,
} from './stack.ts';
import { type ArchiveStore, createLocalTarget } from './target.ts';
import { localTwinValues } from './twin-defaults.ts';
import { httpTwinDrivers } from './twins/http.ts';
import { DEFAULT_HTTP_TWIN_URL } from './twins/http-out.ts';
import { localTwinDrivers, mailTwinDrivers, type TwinDrivers } from './twins/index.ts';
import { DEFAULT_GREENMAIL_IMAPS, parseHostPort } from './twins/mailbox.ts';
import { DEFAULT_MAILPIT_API_URL } from './twins/smtp.ts';

// WP-314k: the runner hosts each scenario's API and worker itself, so it needs the compose stack
// (`pnpm stack:up`) and migrations, not a running `pnpm dev`. SPUR_HOLDOUT_API_URL is ignored.
const STACK_NOTE = 'the local target needs the compose stack (pnpm stack:up) and migrations';
const envSchema = z.object({
  SPUR_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'A postgres:// URL (spur_app)'),
  SPUR_RUNTIME: z.literal('local', {
    error: `SPUR_RUNTIME must be local: ${STACK_NOTE}`,
  }),
  SPUR_SQS_ENDPOINT: z
    .url()
    .refine(isLocalEndpoint, {
      error:
        'the local target sends unsigned SQS calls, so the endpoint must be the local ElasticMQ ' +
        '(a loopback address, localhost or a compose service name), never AWS',
    })
    .default(DEFAULT_SQS_ENDPOINT),
  /**
   * Root of the AS2 folder stub (WP-407), with the worker's default: the `as2` twin drops into
   * and reads from it, and each scenario's worker gets the same folder (WP-314c).
   */
  SPUR_AS2_STUB_DIR: z
    .string()
    .min(1)
    .default('docker/as2-stub')
    .transform((dir) => resolve(dir)),
  // WP-314d: the partner-simulator HTTP twin that `http-out` channels must point at. As for the
  // mail twins (Q-495): https, or http only to a local endpoint.
  SPUR_HOLDOUT_HTTP_TWIN_URL: z
    .url({ protocol: /^https?$/, error: 'an http(s) URL of the partner simulator' })
    .refine((v) => v.startsWith('https://') || (v.startsWith('http://') && isLocalEndpoint(v)), {
      error: 'an https URL, or an http URL on a loopback address, localhost or a compose service',
    })
    .refine(isPlainBase, { error: 'a base URL without credentials, query or fragment' })
    .default(DEFAULT_HTTP_TWIN_URL),
});

/** True when `dir` is a folder the runner can read and write. */
async function usableFolder(dir: string): Promise<boolean> {
  try {
    if (!(await stat(dir)).isDirectory()) return false;
    await access(dir, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The twin drivers of the local target on the local stack (WP-314c): `s3` with the stack's S3
 * credentials (`SPUR_AWS_*`), and `as2` on the AS2 stub at `stubRoot`. `close` releases the S3
 * clients. An invalid stack environment is a usage error naming variables only.
 */
export function localTwinsFromEnv(
  env: Record<string, string | undefined>,
  stubRoot: string,
): { twins: TwinDrivers; archives: ArchiveStore; close(): void } {
  let stack: ReturnType<typeof parseLocalStackEnv>;
  try {
    stack = parseLocalStackEnv(env);
  } catch (error) {
    throw new UsageError(
      `Invalid environment for --target local: ${error instanceof Error ? error.message : 'the local stack'}`,
    );
  }
  const clientFactory = createAwsS3ClientFactory();
  return {
    twins: localTwinDrivers({
      as2: { stubRoot },
      s3: {
        clientFactory,
        stack: {
          credentials: {
            accessKeyId: stack.SPUR_AWS_ACCESS_KEY_ID,
            secretAccessKey: stack.SPUR_AWS_SECRET_ACCESS_KEY,
          },
        },
      },
    }),
    // WP-314h: archive copies are in the stack's own bucket, read with the stack's credentials.
    archives: s3ArchiveStore(
      clientFactory,
      {
        region: stack.SPUR_AWS_REGION,
        endpoint: stack.SPUR_S3_ENDPOINT,
        forcePathStyle: stack.SPUR_S3_FORCE_PATH_STYLE,
        credentials: {
          accessKeyId: stack.SPUR_AWS_ACCESS_KEY_ID,
          secretAccessKey: stack.SPUR_AWS_SECRET_ACCESS_KEY,
        },
      },
      stack.SPUR_S3_BUCKET,
    ),
    close: () => clientFactory.destroy(),
  };
}

/** Where the runner reaches the mail twins (WP-314e); never echoed back in a usage error. */
const mailEnvSchema = z.object({
  // SPEC-Q-495 point 1: https, or http only to a local endpoint.
  SPUR_HOLDOUT_MAILPIT_API_URL: z
    .url()
    .refine((v) => v.startsWith('https://') || (v.startsWith('http://') && isLocalEndpoint(v)), {
      error: 'an https URL, or an http URL on a loopback address, localhost or a compose service',
    })
    .default(DEFAULT_MAILPIT_API_URL),
  // The IMAPS endpoint of the GreenMail behind `pop3` channels (their settings name only POP3S).
  SPUR_HOLDOUT_GREENMAIL_IMAPS: z
    .string()
    .refine((v) => parseHostPort(v) !== undefined, { error: 'host:port' })
    .default(DEFAULT_GREENMAIL_IMAPS),
});

/** True for a base URL the twin paths can be put under: no credentials, query or fragment. */
function isPlainBase(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.username === '' && url.password === '' && url.search === '' && url.hash === '';
}

// The worker's logs go to stderr so the report on stdout stays clean; they carry ids, not payload.
const stderrLog: LogSink = {
  info: () => {},
  warn: (event, fields) =>
    process.stderr.write(`${JSON.stringify({ level: 'warn', event, ...fields })}\n`),
  error: (event, fields) =>
    process.stderr.write(`${JSON.stringify({ level: 'error', event, ...fields })}\n`),
};

/** Lines of a worker on stderr: warnings and errors only, so the report on stdout stays clean. */
const stderrWorkerLog = (line: WorkerLogLine): void => {
  if (line.level === 'warn' || line.level === 'error') {
    process.stderr.write(`${JSON.stringify(line)}\n`);
  }
};

/**
 * Starts an API instance in this process on a free loopback port, from `apps/api` as `pnpm dev`
 * builds it (REQ-ARC-005): the `local` adapter set on `env`, whose bootstrap creates the queues.
 * With `control` (WP-314o) the set runs on the scenario's clock, and its queue is wrapped so that
 * delayed sends are held on that clock, as `startLocalApi` would build it with a `clock`.
 */
export async function inProcessApi(
  env: Record<string, string | undefined>,
  control?: ApiControl,
): Promise<ApiInstance> {
  // Loaded on first use: the CLI's usage errors need none of the API's modules.
  const [
    { buildApi },
    { createLocalApiAdapters },
    { startLocalServer },
    { tenantArtifactsWithEvents, tenantRuns, tenantChannelHealth, stackStartMs },
  ] = await Promise.all([
    import('@spur/api/wiring'),
    import('@spur/api/local-adapters'),
    import('@spur/api/node-adapter'),
    import('./worker.ts'),
  ]);
  const quiet = {
    info: () => {},
    warn: (message: string, data?: Record<string, unknown>) => stderrLog.warn(message, data ?? {}),
    error: (message: string, data?: Record<string, unknown>) =>
      stderrLog.error(message, data ?? {}),
  };
  const source: Record<string, string | undefined> = { ...env, PORT: '0', HOST: '127.0.0.1' };
  const local = await createLocalApiAdapters(
    source.SPUR_RUNTIME === 'memory' ? 'memory' : 'local',
    source,
    quiet,
    control === undefined ? {} : { clock: control.clock },
  );
  const adapters =
    control === undefined
      ? local.adapters
      : { ...local.adapters, queue: control.queue(local.adapters.queue) };
  let api: ReturnType<typeof buildApi>;
  let server: Awaited<ReturnType<typeof startLocalServer>>;
  try {
    api = buildApi(source, quiet, adapters);
  } catch (error) {
    await local.close();
    throw error;
  }
  try {
    server = await startLocalServer({
      graphql: api.yoga,
      inbound: api.inbound,
      port: 0,
      host: '127.0.0.1',
    });
  } catch (error) {
    await api.close();
    await local.close();
    throw error;
  }
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  // WP-541: the API starts with the scenario's stack, before any `clock` step moves its clock.
  const startedAtMs = stackStartMs(control?.clock ?? api.adapters.clock);
  return {
    base: `http://127.0.0.1:${port}`,
    // WP-314n: read through the API's stores while a `worker` fault has the worker stopped.
    artifacts: (tenantId, read) =>
      tenantArtifactsWithEvents(api.adapters, tenantId, read?.events === true, startedAtMs),
    // WP-314h: runs and channel health the same way, while the worker is stopped.
    runs: (tenantId) => tenantRuns(api.adapters, tenantId),
    channelHealth: (tenantId, ids) => tenantChannelHealth(api.adapters, tenantId, ids),
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await api.close();
      await local.close();
    },
  };
}

/** The real parts of a scenario stack on the compose stack (WP-314k). */
export function localStackParts(
  sqsEndpoint: string,
  onWorkerLog: (line: WorkerLogLine) => void = stderrWorkerLog,
): StackParts & {
  startWorker(
    env: Record<string, string | undefined>,
    t: string,
    control: WorkerControl,
  ): Promise<ChildWorker>;
} {
  const queues = sqsQueues(sqsEndpoint);
  return {
    startApi: inProcessApi,
    startWorker: (env, tenantId, control) =>
      spawnWorker(env, tenantId, {
        onLog: onWorkerLog,
        clockOffsetMs: control.clockOffsetMs,
        onHold: control.hold,
      }),
    deleteQueues: (names) => queues.delete(names),
    warn: (event, fields) => stderrLog.warn(event, fields),
  };
}

/**
 * The environment of each scenario's API and worker: the resolved stub folder and the stack's S3
 * variables (WP-314c), and, since the built console sends persisted document ids only, the web
 * build's manifest for the API unless the environment names manifests itself (WP-314m). The MCP
 * server sends persisted document ids only too, so its manifest is loaded the same way (WP-837b).
 */
export function scenarioStackEnv(
  env: Record<string, string | undefined>,
  stubRoot: string,
  manifest: string = webManifest(),
  exists: (path: string) => boolean = existsSync,
  mcpManifest: string = spurMcpManifest(),
): Record<string, string | undefined> {
  return {
    ...env,
    SPUR_AS2_STUB_DIR: stubRoot,
    ...(env.SPUR_PERSISTED_DOCUMENTS || !exists(manifest)
      ? {}
      : { SPUR_PERSISTED_DOCUMENTS: manifest }),
    ...(env.SPUR_MCP_PERSISTED_DOCUMENTS || !exists(mcpManifest)
      ? {}
      : { SPUR_MCP_PERSISTED_DOCUMENTS: mcpManifest }),
  };
}

/** The target of `--target`, configured from the environment (exit 2 when it cannot be). */
export async function localTargetFromEnv(
  name: TargetName,
  env: Record<string, string | undefined>,
): Promise<Target> {
  if (name === 'aws') {
    // WP-608d: the aws target is built from --target-config (aws/target.ts), never from here.
    throw new UsageError('--target aws needs --target-config <file>');
  }
  const parsed = envSchema.safeParse(env);
  const mail = mailEnvSchema.safeParse(env);
  if (!parsed.success || !mail.success) {
    const issues = [...(parsed.error?.issues ?? []), ...(mail.error?.issues ?? [])];
    const fields = issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new UsageError(`Invalid environment for --target local: ${fields.join('; ')}`);
  }
  const stubRoot = parsed.data.SPUR_AS2_STUB_DIR;
  if (!(await usableFolder(stubRoot))) {
    // The variable only, never the path (section 17 reporting rule).
    throw new UsageError('SPUR_AS2_STUB_DIR is not a writable folder; create it or set another');
  }
  const twins = localTwinsFromEnv(env, stubRoot);
  const db = createDbClient({
    connectionString: parsed.data.SPUR_DATABASE_URL,
    applicationName: 'spur-holdout',
  });
  const workerEnv = scenarioStackEnv(env, stubRoot);
  const target = createLocalTarget({
    db: db.db,
    openStack: stackOpener(workerEnv, localStackParts(parsed.data.SPUR_SQS_ENDPOINT)),
    archives: twins.archives,
    twins: {
      ...twins.twins,
      ...mailTwinDrivers({
        smtp: { apiUrl: mail.data.SPUR_HOLDOUT_MAILPIT_API_URL },
        mailbox: { greenmailImaps: mail.data.SPUR_HOLDOUT_GREENMAIL_IMAPS },
      }),
      ...httpTwinDrivers({ twinUrl: parsed.data.SPUR_HOLDOUT_HTTP_TWIN_URL }),
    },
    // WP-608f, Q-886: the CR-065 twin tokens take the compose stack's values.
    twinValues: localTwinValues(env),
    // WP-837: the same partner simulator receives the event webhooks.
    webhookTwinUrl: parsed.data.SPUR_HOLDOUT_HTTP_TWIN_URL,
  });
  return {
    kind: 'local',
    ...(target.profile === undefined ? {} : { profile: target.profile }),
    scrub: (text) => target.scrub?.(text) ?? text,
    open: (setup) => target.open(setup),
    async close() {
      await target.close();
      twins.close();
      await db.close();
    },
  };
}
