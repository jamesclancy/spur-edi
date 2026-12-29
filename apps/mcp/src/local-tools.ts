import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isSpurError } from '@spur/domain';
import { z } from 'zod';
import { newToolCall, ToolFailure } from './client.ts';
import { DATA_NOTE, dataResult, type TextResult, toolError } from './data-block.ts';
import { readOnly, short } from './tool-kit.ts';

// The local tools (WP-817 deliverable 3, Q-956): offered only by the stdio server, and only when
// SPUR_MCP_ROOT is set. They read the developer's own folder and make no network request: no API
// call, and mapping code runs in the CLI's sandbox, which has no network. Every path resolves
// inside the root; `..`, absolute paths and symbolic links that lead out of it are refused.
//
// SPEC-Q-1009: as they make no API request, they write no `audit_event` row; each call writes one
// structured line instead (tool, call id, outcome), never its path, arguments or result.

export const LOCAL_TOOL_NAMES = ['test_mapping_folder', 'validate_grammar_file'] as const;

export type LocalLog = (line: Record<string, unknown>) => void;

/** Entries a mapping folder may hold before the escape check gives up. */
const MAX_ENTRIES = 10_000;
/** Largest grammar file read; the generated D.96A pack's largest file is well under 1 MiB. */
const MAX_GRAMMAR_BYTES = 16 * 1024 * 1024;

const within = (root: string, path: string) => path === root || path.startsWith(`${root}${sep}`);
const outside = () => new ToolFailure('FORBIDDEN', 'The path is outside SPUR_MCP_ROOT');

/**
 * The real path of `path` (relative to `root`, or absolute) when it and every link on the way
 * stay inside `root`; FORBIDDEN otherwise, NOT_FOUND when nothing is there.
 */
export function insideRoot(root: string, path: string): string {
  const target = resolve(root, path);
  if (!within(root, target)) throw outside();
  let real: string;
  try {
    real = realpathSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ToolFailure('NOT_FOUND', 'Nothing is at that path');
    }
    throw new ToolFailure('CONFIG_INVALID', 'The path cannot be read');
  }
  if (!within(root, real)) throw outside();
  return real;
}

/**
 * Refuses a folder that holds a symbolic link leading out of `root`, at any depth, as the folder
 * reader follows links. Links inside the root are followed too, once each.
 */
export function assertNoEscape(root: string, dir: string): void {
  const seen = new Set<string>([dir]);
  const pending = [dir];
  let entries = 0;
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    for (const name of readdirSync(folder)) {
      if (++entries > MAX_ENTRIES) {
        throw new ToolFailure(
          'CONFIG_INVALID',
          `The folder holds more than ${MAX_ENTRIES} entries`,
        );
      }
      const path = join(folder, name);
      let real = path;
      if (lstatSync(path).isSymbolicLink()) {
        try {
          real = realpathSync(path);
        } catch {
          continue; // A dangling link leads nowhere; the folder reader reports it.
        }
        if (!within(root, real)) throw outside();
      }
      if (!seen.has(real) && statSync(real).isDirectory()) {
        seen.add(real);
        pending.push(real);
      }
    }
  }
}

function grammarFormat(file: string): 'yaml' | 'json' {
  if (/\.ya?ml$/i.test(file)) return 'yaml';
  if (/\.json$/i.test(file)) return 'json';
  throw new ToolFailure('CONFIG_INVALID', 'Grammar files are .yaml, .yml or .json');
}

/** Runs the `spur mapping test --json` logic of the CLI (WP-205) on a folder. */
async function testFolder(dir: string, only: string | undefined) {
  // Loaded on first use, as the CLI does: the sandbox and test bench are most of its modules.
  const [{ readMappingFolder, FolderError }, packs, bench, runtime] = await Promise.all([
    import('@spur/cli/src/folder.ts'),
    import('@spur/cli/src/packs.ts'),
    import('@spur/script-runtime/test-bench'),
    import('@spur/script-runtime'),
  ]);
  let folder: ReturnType<typeof readMappingFolder>;
  try {
    folder = readMappingFolder(dir, only);
  } catch (error) {
    if (error instanceof FolderError) throw new ToolFailure('CONFIG_INVALID', error.message);
    throw error;
  }
  const report = await bench.runMappingTests({
    mapping: folder.mapping,
    libModules: folder.libModules,
    cases: folder.cases,
    grammars: packs.layeredSource(folder.grammars, packs.packSource()),
    runtime: runtime.createQuickJsRuntime(),
  });
  return {
    passed: report.passed,
    failed: report.failed,
    // SPEC-Q-1008: each case's output and diff hold document content and are left out.
    cases: report.cases.map((c) => ({ name: c.name, passed: c.passed, error: c.error })),
    compileErrors: report.compileErrors,
    warnings: report.warnings,
    folderWarnings: folder.warnings,
  };
}

async function validateFile(file: string) {
  const format = grammarFormat(file);
  const stat = statSync(file);
  if (!stat.isFile()) throw new ToolFailure('CONFIG_INVALID', 'The path is not a file');
  if (stat.size > MAX_GRAMMAR_BYTES) {
    throw new ToolFailure('CONFIG_INVALID', 'The grammar file is larger than 16 MiB');
  }
  const { parseGrammar } = await import('@spur/grammar');
  try {
    // The CLI's loader: parse, then validateGrammarSchema and the rules the schema cannot express.
    const doc = parseGrammar(readFileSync(file, 'utf8'), format);
    return {
      valid: true,
      editype: doc.editype,
      messageType: doc.messageType,
      version: doc.version,
      extends: doc.extends ?? null,
    };
  } catch (error) {
    if (!isSpurError(error) || error.code !== 'GRAMMAR_INVALID') throw error;
    const issues = (error.details as { issues?: unknown[] } | undefined)?.issues ?? [];
    return { valid: false, message: error.message, issues: issues.slice(0, 100) };
  }
}

export function registerLocalTools(
  server: McpServer,
  deps: { root: string; secret: string; log?: LocalLog | undefined },
): void {
  const { root, secret, log } = deps;
  const run =
    <A>(tool: string, body: (args: A) => Promise<unknown>) =>
    async (args: A): Promise<TextResult> => {
      const call = newToolCall(tool);
      let outcome = 'ok';
      try {
        return dataResult(await body(args), secret);
      } catch (error) {
        const failure =
          error instanceof ToolFailure
            ? error
            : isSpurError(error)
              ? new ToolFailure(error.code, error.message)
              : new ToolFailure('INTERNAL', 'Unexpected error');
        outcome = failure.code;
        return toolError(failure.code, failure.message, secret);
      } finally {
        log?.({ message: 'mcp local tool call', tool, callId: call.callId, outcome });
      }
    };
  const local = { ...readOnly, idempotentHint: true };
  const where =
    'The path is relative to SPUR_MCP_ROOT, or absolute inside it; paths and links that lead out of it are refused. Reads local files only and makes no network request.';

  const testInput = z
    .object({
      path: short(1024).describe('The mapping test folder.'),
      case: short(255).optional().describe('Run only the case of this name.'),
    })
    .strict();
  server.registerTool(
    'test_mapping_folder',
    {
      title: 'Test a local mapping folder',
      description: `Runs the test cases of a local mapping folder as \`spur mapping test --json\` does (mapping.ts, mapping.json, lib/, grammars/, cases/<name>/) and returns the pass and fail counts, each case's result and error, compile errors and usage warnings; never case outputs or diffs. ${where} ${DATA_NOTE}`,
      inputSchema: testInput,
      annotations: local,
    },
    run('test_mapping_folder', async (args: z.infer<typeof testInput>) => {
      const dir = insideRoot(root, args.path);
      if (!statSync(dir).isDirectory()) {
        throw new ToolFailure('CONFIG_INVALID', 'The path is not a folder');
      }
      assertNoEscape(root, dir);
      return testFolder(dir, args.case);
    }),
  );

  const grammarInput = z
    .object({ path: short(1024).describe('The grammar file (.yaml, .yml or .json).') })
    .strict();
  server.registerTool(
    'validate_grammar_file',
    {
      title: 'Validate a local grammar file',
      description: `Validates a local grammar file against the grammar schema and its rules, and returns whether it is valid with its editype, message type and version, or the issues found. ${where} ${DATA_NOTE}`,
      inputSchema: grammarInput,
      annotations: local,
    },
    run('validate_grammar_file', async (args: z.infer<typeof grammarInput>) =>
      validateFile(insideRoot(root, args.path)),
    ),
  );
}
