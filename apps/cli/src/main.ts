import { SpurError } from '@spur/domain';
import type { GrammarSource } from '@spur/grammar';
import type { FileOps } from './grammar/write.ts';
import type { ConnectRunTarget } from './run.ts';

// `spur`, the command line (section 6 `apps/cli`): `spur mapping test`, `spur run` (WP-310) and
// `spur config pull | diff | push` (WP-607), `spur admin create-tenant` (WP-606b) and
// `spur grammar import-x12` (WP-824).
// Exit codes for CI (section 18): 0 when every case passes, 1 when a case fails or the mapping does
// not compile, 2 for usage errors and a folder or fixture that cannot be read. `spur run` keeps the
// same meanings: 0 ok, 1 the run ended in error, 2 usage.

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/** One synchronous Lambda invoke with the operator's AWS credentials (`spur admin`). */
export type OperatorInvoke = (input: {
  functionName: string;
  payload: string;
  region?: string;
}) => Promise<{ payload: string; functionError?: string | undefined }>;

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Relative folders resolve against it; defaults to `process.cwd()`. */
  cwd?: string;
  /** The shared grammar packs; tests may inject a source. Defaults to @spur/grammar-packs. */
  packs?: GrammarSource;
  /** Where `spur run` starts runs; defaults to the local stack from the environment. */
  connect?: ConnectRunTarget;
  /** Between two looks at a running run (`spur run --wait`, `spur config push`). */
  pollMs?: number;
  /** `spur config` reads SPUR_API_KEY and SPUR_API_URL here; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** How `spur config` reaches the API; defaults to the global fetch. */
  fetch?: (input: URL, init: RequestInit) => Promise<Response>;
  /** How `spur config push` waits between polls; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** How `spur admin` invokes the migrate function; defaults to the AWS SDK (adapters-aws). */
  operatorInvoke?: OperatorInvoke;
  /** How `spur grammar import-x12` writes its files; defaults to node:fs. */
  fileOps?: FileOps;
}

export const USAGE = `Usage: spur mapping test <dir> [--json] [--case <name>]
       spur run <routeCode> | --file <path> --channel <code> (spur run --help)
       spur config pull | diff | push ... (spur config --help)
       spur admin create-tenant | recompile-mappings ... (spur admin --help)
       spur grammar import-x12 <template.json> --out <file.yaml> (spur grammar --help)

Runs the test cases of the mapping in <dir> and exits 0 when all pass.

<dir> holds mapping.ts, mapping.json ({ "from", "to" }), optional lib/ (.ts modules,
imported as @lib/<path>) and grammars/ (YAML or JSON), and cases/<name>/ with input.*,
optional expected.* and optional ctx.json (a JSON object).

Exit codes: 0 all cases pass, 1 a case fails or the mapping does not compile,
2 usage error, unreadable folder or fixture, or an unexpected error.

Options:
  --json         print the report as JSON
  --case <name>  run one case
  -h, --help     show this help
`;

/**
 * `main` with a last resort for errors it does not classify: one line on stderr, no stack, and
 * exit 2, never 1, which means a case failed (section 18).
 */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  try {
    return await main(argv, io);
  } catch (error) {
    const label =
      error instanceof SpurError ? error.code : error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`spur: ${label}: ${message.split('\n')[0]}\n`);
    return EXIT_USAGE;
  }
}

/**
 * Loads the local worker runtime only when `spur run` connects: a static import would load it,
 * over two thousand modules, at the start of every command, `spur mapping test` included.
 * `spur run` itself (with @spur/db) loads on demand for the same reason.
 */
const connectOnDemand: ConnectRunTarget = async (warnings) =>
  (await import('./connect.ts')).connectLocalStack(process.env, warnings);

/**
 * Runs `spur` with its arguments (without `node` and the script) and returns the exit code.
 * Each command loads its modules when it runs: `spur mapping test` the test bench, the sandbox
 * and the grammar loader (mapping-test.ts), `spur run` the database. `--help` and usage errors
 * load none of them, so every child process the CLI tests start pays only for its own command.
 */
export async function main(argv: string[], io: CliIo): Promise<number> {
  const [group, command, ...rest] = argv;
  if (group === undefined || group === '--help' || group === '-h') {
    (group === undefined ? io.stderr : io.stdout)(USAGE);
    return group === undefined ? EXIT_USAGE : EXIT_OK;
  }
  if (group === 'mapping' && command === 'test') {
    const { mappingTest } = await import('./mapping-test.ts');
    return mappingTest(rest, io);
  }
  if (group === 'run') {
    const args = command === undefined ? rest : [command, ...rest];
    const { runCommand } = await import('./run.ts');
    return runCommand(args, io, io.connect ?? connectOnDemand);
  }
  if (group === 'config') {
    const { configCommand } = await import('./config/command.ts');
    return configCommand(command === undefined ? [] : [command, ...rest], io);
  }
  if (group === 'admin') {
    const { adminCommand } = await import('./admin.ts');
    return adminCommand(command === undefined ? [] : [command, ...rest], io);
  }
  if (group === 'grammar') {
    const { grammarCommand } = await import('./grammar/command.ts');
    return grammarCommand(command === undefined ? [] : [command, ...rest], io);
  }
  io.stderr(`spur: unknown command ${[group, command].filter(Boolean).join(' ')}\n\n${USAGE}`);
  return EXIT_USAGE;
}
