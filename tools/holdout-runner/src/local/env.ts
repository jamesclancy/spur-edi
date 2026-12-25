import { createDbClient } from '@spur/db';
import type { LogSink } from '@spur/engine';
import { z } from 'zod';
import type { TargetName } from '../cli.ts';
import { UsageError } from '../manifest.ts';
import type { Target } from '../target.ts';
import { type ChildWorker, spawnWorker, type WorkerLogLine } from './child.ts';
import {
  type ApiInstance,
  DEFAULT_SQS_ENDPOINT,
  type StackParts,
  sqsQueues,
  stackOpener,
} from './stack.ts';
import { createLocalTarget } from './target.ts';
import { defaultTwinDrivers, mailTwinDrivers } from './twins/index.ts';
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
});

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

/**
 * SPEC-Q-420: the runner deletes its queues with unsigned SQS calls, so they may go only to a
 * local ElasticMQ: http(s) on a loopback address, `localhost` (or a `.localhost` name) or a
 * single-label compose service name such as `elasticmq`. Anything else, `amazonaws.com` above
 * all, is refused before any call is made.
 */
export function isLocalEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'amazonaws.com' || host.endsWith('.amazonaws.com')) return false;
  if (host === '[::1]') return true;
  if (/^127(\.\d{1,3}){3}$/.test(host)) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  // A compose service name: one DNS label, not a number (an IPv4 address in another form).
  return /^[a-z][a-z0-9-]{0,62}$/.test(host);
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
 */
export async function inProcessApi(env: Record<string, string | undefined>): Promise<ApiInstance> {
  // Loaded on first use: the CLI's usage errors need none of the API's modules.
  const [{ startLocalApi }, { startLocalServer }] = await Promise.all([
    import('@spur/api/src/wiring.ts'),
    import('@spur/api/src/node-adapter.ts'),
  ]);
  const quiet = {
    info: () => {},
    warn: (message: string, data?: Record<string, unknown>) => stderrLog.warn(message, data ?? {}),
    error: (message: string, data?: Record<string, unknown>) =>
      stderrLog.error(message, data ?? {}),
  };
  const api = await startLocalApi({ ...env, PORT: '0', HOST: '127.0.0.1' }, quiet);
  let server: Awaited<ReturnType<typeof startLocalServer>>;
  try {
    server = await startLocalServer({
      graphql: api.yoga,
      inbound: api.inbound,
      port: 0,
      host: '127.0.0.1',
    });
  } catch (error) {
    await api.close();
    throw error;
  }
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await api.close();
    },
  };
}

/** The real parts of a scenario stack on the compose stack (WP-314k). */
export function localStackParts(
  sqsEndpoint: string,
  onWorkerLog: (line: WorkerLogLine) => void = stderrWorkerLog,
): StackParts & {
  startWorker(env: Record<string, string | undefined>, t: string): Promise<ChildWorker>;
} {
  const queues = sqsQueues(sqsEndpoint);
  return {
    startApi: inProcessApi,
    startWorker: (env, tenantId) => spawnWorker(env, tenantId, { onLog: onWorkerLog }),
    deleteQueues: (names) => queues.delete(names),
    warn: (event, fields) => stderrLog.warn(event, fields),
  };
}

/** The target of `--target`, configured from the environment (exit 2 when it cannot be). */
export async function localTargetFromEnv(
  name: TargetName,
  env: Record<string, string | undefined>,
): Promise<Target> {
  if (name === 'aws') {
    // SPEC-Q-287 point 5: the API has no tenant creation for staging yet; G6 work.
    throw new UsageError(
      '--target aws is not available yet (Q-287); staging runs are Gate G6 work',
    );
  }
  const parsed = envSchema.safeParse(env);
  const mail = mailEnvSchema.safeParse(env);
  if (!parsed.success || !mail.success) {
    const issues = [...(parsed.error?.issues ?? []), ...(mail.error?.issues ?? [])];
    const fields = issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new UsageError(`Invalid environment for --target local: ${fields.join('; ')}`);
  }
  const db = createDbClient({
    connectionString: parsed.data.SPUR_DATABASE_URL,
    applicationName: 'spur-holdout',
  });
  const target = createLocalTarget({
    db: db.db,
    openStack: stackOpener(env, localStackParts(parsed.data.SPUR_SQS_ENDPOINT)),
    twins: {
      ...defaultTwinDrivers,
      ...mailTwinDrivers({
        smtp: { apiUrl: mail.data.SPUR_HOLDOUT_MAILPIT_API_URL },
        mailbox: { greenmailImaps: mail.data.SPUR_HOLDOUT_GREENMAIL_IMAPS },
      }),
    },
  });
  return {
    open: (setup) => target.open(setup),
    async close() {
      await target.close();
      await db.close();
    },
  };
}
