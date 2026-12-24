import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SpurError } from '@spur/domain';
import { createQuickJsRuntime } from '@spur/script-runtime';
import {
  type MappingTestReport,
  runMappingTests,
  type TestScriptError,
  type UsageWarning,
} from '@spur/script-runtime/test-bench';
import { FolderError, readMappingFolder } from './folder.ts';
import { type CliIo, EXIT_FAILED, EXIT_OK, EXIT_USAGE, USAGE } from './main.ts';
import { layeredSource, packSource } from './packs.ts';

// `spur mapping test` (WP-205). main.ts loads this module only for that command: the test bench,
// the sandbox and the grammar loader are most of the modules the CLI has, and `spur --help`,
// usage errors and `spur run` need none of them.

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

export async function mappingTest(args: string[], io: CliIo): Promise<number> {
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
