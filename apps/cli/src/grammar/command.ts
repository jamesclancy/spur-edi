import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { SpurError } from '@spur/domain';
import {
  type GrammarIssue,
  importX12Definition,
  parseGrammar,
  type X12ImportResult,
} from '@spur/grammar';
import type { CliIo } from '../main.ts';
import { createLocator, jsonErrorAt, lineAtPosition } from './locate.ts';
import { toYaml } from './yaml.ts';

// `spur grammar import-x12 <template> --out <file.yaml>` (WP-824, REQ-GRM-020): turns a
// customer-supplied X12 definition in the REQ-GRM-012 template into grammar YAML through
// `importX12Definition` from @spur/grammar, and writes the template's code lists beside it in
// codes/<code>.json (SPEC-Q-1082). Exit codes as for the rest of the CLI: 0 written, 1 the
// template has problems (each with its row, field and message), 2 usage, an unreadable template
// or an --out that exists without --force. Spur bundles no ASC X12 content (ADR-012).

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

/** Largest template file read, in bytes; the file comes from outside (REQ-CON-003). */
export const TEMPLATE_MAX_BYTES = 4 * 1024 * 1024;

export const GRAMMAR_USAGE = `Usage: spur grammar import-x12 <template.json> --out <file.yaml> [--force] [--json]

Imports a customer-supplied X12 transaction-set definition in the JSON template of
packages/grammar/docs/x12-definition-template.md and writes it as grammar YAML to --out.
The template's code lists go beside it, one codes/<code>.json file each. Spur ships no
X12 transaction sets; you supply the definition (ADR-012).

Exit codes: 0 written, 1 the template has problems (printed with row, field and message),
2 usage error, unreadable template, or an output file that exists without --force.

Options:
  --out <file.yaml>  where to write the grammar
  --force            overwrite the grammar and code list files if they exist
  --json             print the result or the problems as JSON
  -h, --help         show this help
`;

const OPTIONS = {
  out: { type: 'string' },
  force: { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

/** A usage error: exit 2 with the usage text. */
class UsageError extends Error {}
/** A file that cannot be read or written as asked: exit 2 without the usage text. */
class FileError extends Error {}

/** One problem of a template, as printed (AC2). */
export interface TemplateProblem {
  /** 1-based line in the template file (SPEC-Q-1081). */
  row: number;
  /** The JSON Pointer of the problem in the template; empty for the whole file. */
  field: string;
  message: string;
  keyword: string;
}

/** Control characters but tab, so a template cannot drive the terminal. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g;
const printable = (text: string): string =>
  text.replace(CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Runs `spur grammar <command> ...` and returns the exit code. */
export async function grammarCommand(argv: string[], io: CliIo): Promise<number> {
  const [command, ...args] = argv;
  if (command === undefined || command === '--help' || command === '-h') {
    (command === undefined ? io.stderr : io.stdout)(GRAMMAR_USAGE);
    return command === undefined ? EXIT_USAGE : EXIT_OK;
  }
  try {
    if (command !== 'import-x12') throw new UsageError(`unknown command grammar ${command}`);
    return await importX12(args, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`spur grammar: ${printable(error.message)}\n\n${GRAMMAR_USAGE}`);
      return EXIT_USAGE;
    }
    if (error instanceof FileError) {
      io.stderr(`spur grammar: ${printable(error.message)}\n`);
      return EXIT_USAGE;
    }
    throw error;
  }
}

async function importX12(args: string[], io: CliIo): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(GRAMMAR_USAGE);
    return EXIT_OK;
  }
  if (positionals.length !== 1) throw new UsageError('import-x12 needs one <template.json>');
  if (values.out === undefined) throw new UsageError('import-x12 needs --out <file.yaml>');
  const cwd = io.cwd ?? process.cwd();
  const source = resolve(cwd, positionals[0] as string);
  const out = resolve(cwd, values.out);
  const json = values.json === true;
  // SPEC-Q-1080: the library reads the JSON template only; there is no CSV form yet.
  if (extname(source).toLowerCase() === '.csv') {
    throw new FileError(`${source}: only the JSON template is supported; the CSV form is not`);
  }

  const text = await readTemplate(source);
  const result = importOrProblems(text);
  if ('problems' in result) {
    printProblems(io, result.problems, json);
    return EXIT_FAILED;
  }

  const yaml = toYaml(result.grammar);
  // The writer is checked on every import: what lands in --out reads back as the same grammar.
  if (!isDeepStrictEqual(parseGrammar(yaml, 'yaml'), result.grammar)) {
    throw new SpurError('INTERNAL', 'The grammar YAML did not read back as the imported grammar');
  }
  // SPEC-Q-1082: the code lists go to codes/<code>.json beside --out, as in the shipped packs.
  const files = [
    ...result.codeLists.map((list) => ({
      path: join(dirname(out), 'codes', `${basename(list.code)}.json`),
      text: `${JSON.stringify(list, null, 2)}\n`,
    })),
    // The grammar last: a grammar on disk means its code lists are there too.
    { path: out, text: yaml },
  ];
  if (values.force !== true) {
    for (const file of files) {
      if (await exists(file.path)) {
        throw new UsageError(`${file.path} exists; give --force to overwrite it`);
      }
    }
  }
  if (result.codeLists.length > 0) await mkdir(join(dirname(out), 'codes'), { recursive: true });
  for (const file of files) await writeWhole(file.path, file.text);

  const ref = `x12/${result.grammar.messageType}@${result.grammar.version}`;
  const codeLists = result.codeLists.map((list) => list.code);
  if (json) {
    io.stdout(`${JSON.stringify({ ok: true, grammar: ref, out, codeLists }, null, 2)}\n`);
  } else {
    const lists = codeLists.length === 0 ? '' : ` and ${codeLists.length} code list(s) in codes/`;
    io.stdout(`${printable(`grammar ${ref} written to ${out}${lists}`)}\n`);
  }
  return EXIT_OK;
}

/** The template's text, at most TEMPLATE_MAX_BYTES, without a leading byte order mark. */
async function readTemplate(path: string): Promise<string> {
  let bytes: Buffer;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error('not a file');
    if (info.size > TEMPLATE_MAX_BYTES) {
      throw new FileError(`${path} is larger than ${TEMPLATE_MAX_BYTES} bytes`);
    }
    bytes = await readFile(path);
  } catch (error) {
    if (error instanceof FileError) throw error;
    throw new FileError(`cannot read ${path}`);
  }
  // The file may have grown between stat and read.
  if (bytes.byteLength > TEMPLATE_MAX_BYTES) {
    throw new FileError(`${path} is larger than ${TEMPLATE_MAX_BYTES} bytes`);
  }
  const text = bytes.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Imports the template, or lists its problems with rows. */
function importOrProblems(text: string): X12ImportResult | { problems: TemplateProblem[] } {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch (error) {
    // V8 quotes part of the text in some messages; keep only its description of the fault.
    const detail = ((error as Error).message.split(/ in JSON at position|, "/)[0] ?? '').trim();
    const at = jsonErrorAt(text);
    return {
      problems: [
        {
          row: at < 0 ? 1 : lineAtPosition(text, at),
          field: '',
          message: `is not valid JSON: ${detail}`,
          keyword: 'json',
        },
      ],
    };
  }
  try {
    return importX12Definition(input);
  } catch (error) {
    if (!(error instanceof SpurError) || error.code !== 'GRAMMAR_INVALID') throw error;
    const issues = (error.details?.issues ?? []) as GrammarIssue[];
    // SPEC-Q-1081: row is the template line of the problem's JSON Pointer.
    const locate = createLocator(
      text,
      issues.map((issue) => issue.path),
    );
    return {
      problems: issues.map((issue) => ({
        row: locate(issue.path),
        field: issue.path,
        message: issue.message,
        keyword: issue.keyword,
      })),
    };
  }
}

function printProblems(io: CliIo, problems: TemplateProblem[], json: boolean): void {
  if (json) {
    io.stdout(`${JSON.stringify({ ok: false, problems }, null, 2)}\n`);
    return;
  }
  const lines = problems.map((p) => printable(`row ${p.row}, field ${p.field}: ${p.message}`));
  const count = `${problems.length} problem${problems.length === 1 ? '' : 's'}`;
  io.stdout(`${lines.join('\n')}\n\nThe template has ${count}; nothing was written.\n`);
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/** Writes beside the target and renames, so a file is never left partial (AC3). */
async function writeWhole(path: string, text: string): Promise<void> {
  const temp = `${path}.${randomBytes(6).toString('hex')}.partial`;
  try {
    await writeFile(temp, text, { flag: 'wx' });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw new FileError(
      `cannot write ${path}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
    );
  }
}
