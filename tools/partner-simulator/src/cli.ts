import { parseArgs } from 'node:util';
import { CaptureStore } from './capture.ts';
import {
  isPersonaName,
  loadPersona,
  PERSONA_DIR,
  PERSONA_NAMES,
  type PersonaConfig,
  type PersonaName,
} from './config.ts';
import { defaultContextParts, type SimContext, systemClock } from './context.ts';
import { parseSimEnv, type SimEnv, splitHostKeys } from './env.ts';
import { type FixturePersonas, sampleFiles, writeSampleFiles } from './fixtures.ts';
import { formatReport, type RunReport, runReportSchema } from './report.ts';
import { runPersonas } from './runner.ts';
import { type SimulatorService, startSimulatorService } from './service.ts';
import { WebhookInbox } from './webhook.ts';

export const USAGE = `Usage: spur-sim <command> [options]

Commands:
  run        Run personas once and print the report (exit 1 on any mismatch)
             --persona <name>  retailco, bigbox, flatfile or chaos; repeat for several (default all)
             --seed <seed>     reproduce a run (default: the current time)
             --in-process      run here instead of in the partner-simulator service
             --json            print the report as JSON
  serve      Start the long-running service: health, webhooks and runs
  fixtures   Write the sample documents for a seed
             --seed <seed> --out <dir>
  list       List the personas
`;

export interface CliIo {
  env: Record<string, string | undefined>;
  out(text: string): void;
  err(text: string): void;
  fetch: typeof fetch;
  /** Resolves when the service should stop (a signal). */
  stopped?: Promise<void>;
  onServe?: (service: SimulatorService) => void;
}

/** Builds the context of one run from the environment. */
export function contextFromEnv(env: SimEnv, seed: string, webhooks: WebhookInbox): SimContext {
  return {
    ...defaultContextParts,
    seed,
    sftp: {
      host: env.SPUR_SIM_SFTP_HOST,
      port: env.SPUR_SIM_SFTP_PORT,
      username: env.SPUR_SIM_SFTP_USER,
      password: env.SPUR_SIM_SFTP_PASSWORD,
      hostKeys: splitHostKeys(env.SPUR_SIM_SFTP_HOST_KEYS),
    },
    as2StubRoot: env.SPUR_SIM_AS2_STUB_ROOT,
    ...(env.SPUR_SIM_HTTP_IN_URL
      ? {
          httpIn: {
            url: env.SPUR_SIM_HTTP_IN_URL,
            ...(env.SPUR_SIM_HTTP_IN_API_KEY ? { apiKey: env.SPUR_SIM_HTTP_IN_API_KEY } : {}),
          },
        }
      : {}),
    webhooks,
  };
}

const loadAll = (env: SimEnv, names: readonly PersonaName[] = PERSONA_NAMES): PersonaConfig[] =>
  names.map((n) => loadPersona(n, env.SPUR_SIM_PERSONA_DIR ?? PERSONA_DIR));

function printReport(report: RunReport, json: boolean, io: CliIo): number {
  io.out(json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  return report.ok ? 0 : 1;
}

async function runCommand(
  values: Record<string, unknown>,
  env: SimEnv,
  io: CliIo,
): Promise<number> {
  const requested = (values.persona as string[] | undefined) ?? [];
  const unknown = requested.filter((n) => !isPersonaName(n));
  if (unknown.length > 0) {
    io.err(`Unknown persona; choose from ${PERSONA_NAMES.join(', ')}\n`);
    return 2;
  }
  const names = requested.length > 0 ? (requested as PersonaName[]) : undefined;
  const seed = values.seed as string | undefined;
  const json = values.json === true;
  if (values['in-process'] === true) {
    const webhooks = new WebhookInbox();
    const personas = loadAll(env, names);
    // The webhook receiver runs for the length of the run, so FlatFile Inc can be confirmed.
    const service = await startSimulatorService({
      host: env.SPUR_SIM_LISTEN_HOST,
      port: env.SPUR_SIM_LISTEN_PORT,
      personas,
      webhooks,
      context: (s) => contextFromEnv(env, s, webhooks),
    });
    try {
      const report = await runPersonas(
        personas,
        contextFromEnv(env, seed ?? String(systemClock.now()), webhooks),
      );
      return printReport(report, json, io);
    } finally {
      await service.close();
    }
  }
  let response: Response;
  try {
    response = await io.fetch(new URL('/runs', env.SPUR_SIM_SERVICE_URL), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...(names ? { personas: names } : {}), ...(seed ? { seed } : {}) }),
    });
  } catch {
    io.err('The partner-simulator service is not reachable; start the stack or use --in-process\n');
    return 2;
  }
  const parsed = runReportSchema.safeParse(await response.json().catch(() => undefined));
  if (response.status !== 200 || !parsed.success) {
    io.err(`The partner-simulator service refused the run (HTTP ${response.status})\n`);
    return 2;
  }
  return printReport(parsed.data, json, io);
}

/** `spur-sim`; returns the exit code. */
export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  function parse() {
    return parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        persona: { type: 'string', multiple: true },
        seed: { type: 'string' },
        out: { type: 'string' },
        json: { type: 'boolean' },
        'in-process': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  }
  try {
    parsed = parse();
  } catch {
    io.err(USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  const command = positionals[0];
  if (values.help === true || command === undefined) {
    io.out(USAGE);
    return command === undefined && values.help !== true ? 2 : 0;
  }
  let env: SimEnv;
  try {
    env = parseSimEnv(io.env);
  } catch (error) {
    io.err(`${(error as Error).message}\n`);
    return 2;
  }
  switch (command) {
    case 'run':
      return runCommand(values, env, io);
    case 'list':
      for (const p of loadAll(env)) io.out(`${p.persona}\t${p.displayName}\n`);
      return 0;
    case 'fixtures': {
      if (values.seed === undefined || values.out === undefined) {
        io.err(USAGE);
        return 2;
      }
      const [retailco, bigbox, flatfile, chaos] = loadAll(env);
      const written = await writeSampleFiles(
        sampleFiles({ retailco, bigbox, flatfile, chaos } as FixturePersonas, values.seed),
        values.out,
      );
      io.out(`wrote ${written.length} sample files\n`);
      return 0;
    }
    case 'serve': {
      const webhooks = new WebhookInbox();
      const service = await startSimulatorService({
        host: env.SPUR_SIM_LISTEN_HOST,
        port: env.SPUR_SIM_LISTEN_PORT,
        personas: loadAll(env),
        webhooks,
        captures: new CaptureStore({
          maxCount: env.SPUR_SIM_CAPTURE_MAX_COUNT,
          maxBytes: env.SPUR_SIM_CAPTURE_MAX_BYTES,
        }),
        context: (seed) => contextFromEnv(env, seed, webhooks),
      });
      io.onServe?.(service);
      io.out(`partner-simulator listening on ${service.url}\n`);
      await (io.stopped ?? new Promise<void>(() => undefined));
      await service.close();
      return 0;
    }
    default:
      io.err(USAGE);
      return 2;
  }
}
