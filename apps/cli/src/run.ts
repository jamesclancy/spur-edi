import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SEED_IDS } from '@spur/db';
import { isSpurError } from '@spur/domain';
import type { LogSink, RunFunctions } from '@spur/engine';
import type { ConfigSnapshots, Run, RunCounts, TrackingStore } from '@spur/ports';
import { z } from 'zod';

// `spur run` (WP-310, section 8 "Manual"): runs a route now, or submits one file, against the local
// stack, as the API's `runRoute` and `submitInbound` do.

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export const RUN_USAGE = `Usage: spur run <routeCode> [--tenant <slug | id>] [--wait] [--json]
       spur run --file <path> --channel <code> [--tenant <slug | id>] [--wait] [--json]

Starts a manual run on the local stack (pnpm dev) and prints its id. The first form polls the
route's inbound channels now; the second receives one file on an inbound channel.

Exit codes: 0 the run started (with --wait: ended ok), 1 it could not start, timed out or
ended in error, 2 usage error.

Options:
  --tenant <slug | id>  tenant, a seed slug (acme, globex) or a tenant id; default acme
  --file <path>         the file to submit
  --channel <code>      the inbound channel that receives it
  --wait                wait for the run to end and print its counts
  --timeout <seconds>   how long --wait waits; default 300
  --json                print warnings on stderr as JSON lines
  -h, --help            show this help
`;

/** What `spur run` needs from the stack; `connectLocalStack` builds it from the environment. */
export interface RunTarget {
  runs: Pick<RunFunctions, 'runRoute' | 'submitInbound'>;
  tracking: Pick<TrackingStore, 'getRun' | 'getRunCounts'>;
  configSnapshots: Pick<ConfigSnapshots, 'current'>;
  close(): Promise<void>;
}

/** Connects to the stack; what is worth a warning while connecting goes to `warnings`. */
export type ConnectRunTarget = (warnings: LogSink) => Promise<RunTarget>;

/** A warning's code, when its fields carry one as a string. */
const codeOf = (data: Record<string, unknown> | undefined): string | undefined =>
  typeof data?.code === 'string' ? data.code : undefined;

/**
 * The warnings of connecting, on stderr (WP-718): one line `warning: <message> (<code>)` each, or
 * with `json` one JSON line as the worker logs it. The fields are the worker's own, which name
 * variables and codes but never a path or a secret.
 */
export function stderrWarnings(stderr: (text: string) => void, json: boolean): LogSink {
  return {
    info() {},
    warn: (message, data) => {
      if (json) {
        stderr(`${JSON.stringify({ level: 'warn', message, ...data })}\n`);
        return;
      }
      const code = codeOf(data);
      stderr(`warning: ${message}${code === undefined ? '' : ` (${code})`}\n`);
    },
    error() {},
  };
}

export interface RunIo {
  stdout(text: string): void;
  stderr(text: string): void;
  cwd?: string;
  /** Between two looks at a running run. Default 500 ms. */
  pollMs?: number;
}

const ACTOR = 'cli';
const idSchema = z.uuid();

class UsageError extends Error {}

interface Request {
  tenantId: string;
  routeCode?: string | undefined;
  file?: { path: string; channel: string } | undefined;
  wait: boolean;
  json: boolean;
  timeoutMs: number;
}

function parseRequest(args: string[], cwd: string): Request | 'help' {
  let parsed: ReturnType<typeof parseRunArgs>;
  try {
    parsed = parseRunArgs(args);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) return 'help';
  const seedTenants: Record<string, string> = SEED_IDS.tenants;
  const tenant = values.tenant ?? 'acme';
  const tenantId = (seedTenants[tenant] ?? tenant).toLowerCase();
  if (!idSchema.safeParse(tenantId).success) {
    throw new UsageError(`--tenant takes a seed slug or a tenant id, not ${tenant}`);
  }
  const timeout = Number(values.timeout ?? '300');
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new UsageError('--timeout takes a positive number of seconds');
  }
  const common = {
    tenantId,
    wait: values.wait ?? false,
    json: values.json ?? false,
    timeoutMs: timeout * 1000,
  };
  if (values.file !== undefined) {
    if (positionals.length > 0) throw new UsageError('give a route code or --file, not both');
    if (values.channel === undefined) throw new UsageError('--file needs --channel <code>');
    return { ...common, file: { path: resolve(cwd, values.file), channel: values.channel } };
  }
  if (values.channel !== undefined) throw new UsageError('--channel goes with --file');
  if (positionals.length !== 1) throw new UsageError('give one route code');
  return { ...common, routeCode: positionals[0] };
}

function parseRunArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      tenant: { type: 'string' },
      file: { type: 'string' },
      channel: { type: 'string' },
      wait: { type: 'boolean' },
      json: { type: 'boolean' },
      timeout: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}

async function start(target: RunTarget, request: Request): Promise<Run> {
  const { tenantId } = request;
  const config = await target.configSnapshots.current(tenantId);
  if (request.file !== undefined) {
    const { path, channel: code } = request.file;
    const channel = config.channels.find((c) => c.code === code && c.direction === 'in');
    if (channel === undefined) throw new UsageError(`no active inbound channel has code ${code}`);
    const info = await stat(path).catch(() => undefined);
    if (info === undefined || !info.isFile()) throw new UsageError(`cannot read ${path}`);
    const name = basename(path);
    return target.runs.submitInbound(
      tenantId,
      {
        channelId: channel.id,
        // One upload per call, so the same file can be submitted again.
        file: {
          remoteId: `cli/${randomUUID()}/${name}`,
          name,
          size: info.size,
          modifiedAt: info.mtime,
          open: async () => createReadStream(path),
        },
      },
      ACTOR,
    );
  }
  const route = config.routes.find((r) => r.code === request.routeCode);
  if (route === undefined) throw new UsageError(`no active route has code ${request.routeCode}`);
  return target.runs.runRoute(tenantId, route.id, ACTOR);
}

async function awaitEnd(
  target: RunTarget,
  run: Run,
  timeoutMs: number,
  pollMs: number,
): Promise<Run | undefined> {
  const until = performance.now() + timeoutMs;
  for (let current: Run | null = run; ; ) {
    if (current !== null && current.status !== 'running') return current;
    if (performance.now() > until) return undefined;
    await new Promise((done) => setTimeout(done, pollMs));
    current = await target.tracking.getRun(run.tenantId, run.id);
  }
}

/** `CODE: message` for a SpurError, the message otherwise. */
const reason = (error: unknown): string => {
  if (isSpurError(error)) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
};

const countsLine = ({ pending, ok, error }: RunCounts): string =>
  `pending ${pending}, ok ${ok}, error ${error}`;

/** `spur run`; returns the exit code. */
export async function runCommand(
  args: string[],
  io: RunIo,
  connect: ConnectRunTarget,
): Promise<number> {
  let request: Request | 'help';
  try {
    request = parseRequest(args, io.cwd ?? process.cwd());
  } catch (error) {
    io.stderr(`spur: ${(error as Error).message}\n\n${RUN_USAGE}`);
    return EXIT_USAGE;
  }
  if (request === 'help') {
    io.stdout(RUN_USAGE);
    return EXIT_OK;
  }
  let target: RunTarget;
  try {
    target = await connect(stderrWarnings(io.stderr, request.json));
  } catch (error) {
    // Not a usage error: the stack is down or did not answer (the start check names the service).
    io.stderr(`spur: could not reach the local stack: ${reason(error)}\n`);
    return EXIT_FAILED;
  }
  try {
    let run: Run;
    try {
      run = await start(target, request);
    } catch (error) {
      if (error instanceof UsageError) {
        io.stderr(`spur: ${error.message}\n`);
        return EXIT_USAGE;
      }
      io.stderr(`spur: the run did not start: ${reason(error)}\n`);
      return EXIT_FAILED;
    }
    io.stdout(`run ${run.id} started\n`);
    if (!request.wait) return EXIT_OK;
    try {
      const ended = await awaitEnd(target, run, request.timeoutMs, io.pollMs ?? 500);
      if (ended === undefined) {
        io.stderr(`spur: run ${run.id} is still running after ${request.timeoutMs / 1000} s\n`);
        return EXIT_FAILED;
      }
      const counts = await target.tracking.getRunCounts(run.tenantId, run.id, { snapshot: true });
      io.stdout(`run ${run.id} ${ended.status}: ${countsLine(counts)}\n`);
      return ended.status === 'ok' ? EXIT_OK : EXIT_FAILED;
    } catch (error) {
      io.stderr(`spur: could not read run ${run.id}: ${reason(error)}\n`);
      return EXIT_FAILED;
    }
  } finally {
    await target.close();
  }
}
