import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SpurError } from '@spur/domain';
import type { GrammarSource } from '@spur/grammar';
import { createQuickJsRuntime } from '@spur/script-runtime';
import {
  type MappingTestReport,
  runMappingTests,
  type TestScriptError,
  type UsageWarning,
} from '@spur/script-runtime/test-bench';
import { FolderError, readMappingFolder } from './folder.ts';
import { layeredSource, packSource } from './packs.ts';
import type { ConnectRunTarget } from './run.ts';

// `spur`, the command line (section 6 `apps/cli`): `spur mapping test` and `spur run` (WP-310).
// Exit codes for CI (section 18): 0 when every case passes, 1 when a case fails or the mapping does
// not compile, 2 for usage errors and a folder or fixture that cannot be read. `spur run` keeps the
// same meanings: 0 ok, 1 the run ended in error, 2 usage.

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Relative folders resolve against it; defaults to `process.cwd()`. */
  cwd?: string;
  /** The shared grammar packs; tests may inject a source. Defaults to @spur/grammar-packs. */
  packs?: GrammarSource;
  /** Where `spur run` starts runs; defaults to the local stack from the environment. */
  connect?: ConnectRunTarget;
  /** Between two looks at a running run (`spur run --wait`). */
  pollMs?: number;
}

export const USAGE = `Usage: spur mapping test <dir> [--json] [--case <name>]
       spur run <routeCode> | --file <path> --channel <code> (spur run --help)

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

const location = (e: TestScriptError): string =>
  e.file === undefined ? '' : ` at ${e.file}:${e.line ?? 1}:${e.column ?? 1}`;

const errorLine = (e: TestScriptError): string => `${e.code}${location(e)}: ${e.message}`;

/** `warning USAGE_NOT_USED_READ BGM C002.1131: <message>`; a warning may lack path and field. */
const warningLine = (w: UsageWarning): string => {
  const at = [w.path, w.fieldAddr].filter((s) => s !== undefined && s !== '').join(' ');
  return `${w.severity.toLowerCase()} ${w.code}${at === '' ? '' : ` ${at}`}: ${w.message}`;
};

/**
 * The human report: one line per case, then each failure's diff or error, then the section 14
 * usage warnings. Warnings never change the exit code.
 */
export function formatReport(report: MappingTestReport): string {
  const lines: string[] = [];
  for (const e of report.compileErrors) lines.push(`compile error ${errorLine(e)}`);
  if (report.compileErrors.length > 0) lines.push('');
  for (const c of report.cases) lines.push(`${c.passed ? 'pass' : 'FAIL'} ${c.name}`);
  const failures = report.compileErrors.length > 0 ? [] : report.cases.filter((c) => !c.passed);
  for (const c of failures) {
    lines.push('', `--- ${c.name}`);
    if (c.error !== null) lines.push(errorLine(c.error));
    if (c.diff !== null) lines.push(c.diff);
  }
  if (report.warnings.length > 0) lines.push('', ...report.warnings.map(warningLine));
  lines.push('', `${report.passed} passed, ${report.failed} failed`);
  return `${lines.join('\n')}\n`;
}

async function mappingTest(args: string[], io: CliIo): Promise<number> {
  let parsed: ReturnType<typeof parseTestArgs>;
  try {
    parsed = parseTestArgs(args);
  } catch (error) {
    io.stderr(`spur: ${(error as Error).message}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(USAGE);
    return EXIT_OK;
  }
  if (positionals.length !== 1) {
    io.stderr(`spur: mapping test takes one folder\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  const dir = resolve(io.cwd ?? process.cwd(), positionals[0] as string);
  try {
    const folder = readMappingFolder(dir, values.case);
    for (const warning of folder.warnings) io.stderr(`spur: warning: ${warning}\n`);
    const report = await runMappingTests({
      mapping: folder.mapping,
      libModules: folder.libModules,
      cases: folder.cases,
      grammars: layeredSource(folder.grammars, io.packs ?? packSource()),
      runtime: createQuickJsRuntime(),
    });
    io.stdout(values.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
    return report.failed === 0 && report.compileErrors.length === 0 ? EXIT_OK : EXIT_FAILED;
  } catch (error) {
    if (error instanceof FolderError) {
      io.stderr(`spur: ${error.message}\n`);
      return EXIT_USAGE;
    }
    if (error instanceof SpurError && error.code === 'GRAMMAR_INVALID') {
      io.stderr(`spur: ${error.message}\n`);
      return EXIT_USAGE;
    }
    throw error;
  }
}

function parseTestArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: 'boolean', default: false },
      case: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
}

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
const connectOnDemand: ConnectRunTarget = async () =>
  (await import('./connect.ts')).connectLocalStack();

/** Runs `spur` with its arguments (without `node` and the script) and returns the exit code. */
export async function main(argv: string[], io: CliIo): Promise<number> {
  const [group, command, ...rest] = argv;
  if (group === undefined || group === '--help' || group === '-h') {
    (group === undefined ? io.stderr : io.stdout)(USAGE);
    return group === undefined ? EXIT_USAGE : EXIT_OK;
  }
  if (group === 'mapping' && command === 'test') return mappingTest(rest, io);
  if (group === 'run') {
    const args = command === undefined ? rest : [command, ...rest];
    const { runCommand } = await import('./run.ts');
    return runCommand(args, io, io.connect ?? connectOnDemand);
  }
  io.stderr(`spur: unknown command ${[group, command].filter(Boolean).join(' ')}\n\n${USAGE}`);
  return EXIT_USAGE;
}
