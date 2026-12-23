import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { editypeSchema, SpurError } from '@spur/domain';
import type { GrammarDocument } from '@spur/grammar';
import { type MappingTestCase, parseCtxFixture } from '@spur/script-runtime/test-bench';
import { z } from 'zod';
import { readGrammarFolder } from './packs.ts';

// Reads a mapping test folder (Q-227 point 3):
//   mapping.ts            the mapping
//   mapping.json          { from, to }, as the mapping row stores them
//   lib/                  optional `@lib/*` modules (Q-226): lib/text.ts is `@lib/text`
//   grammars/             optional grammar files (YAML or JSON)
//   cases/<name>/         input.*, optional expected.* and optional ctx.json
// Anything missing or malformed is a usage problem (exit code 2), reported as a FolderError.

/** A folder or fixture that cannot be read; `spur` exits with code 2. */
export class FolderError extends Error {
  override readonly name = 'FolderError';
}

const messageRef = z.strictObject({ editype: editypeSchema, messageType: z.string().min(1) });
const mappingJsonSchema = z.strictObject({ from: messageRef, to: messageRef });

export interface MappingFolder {
  dir: string;
  mapping: {
    source: string;
    path: string;
    from: z.infer<typeof messageRef>;
    to: z.infer<typeof messageRef>;
  };
  libModules: Record<string, string>;
  /** Problems that do not stop the run, such as ignored files; printed on stderr. */
  warnings: string[];
  grammars: GrammarDocument[];
  cases: MappingTestCase[];
}

function readText(path: string, what: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new FolderError(`Cannot read ${what} ${path}`);
  }
}

function readBytes(path: string, what: string): Buffer {
  try {
    return readFileSync(path);
  } catch {
    throw new FolderError(`Cannot read ${what} ${path}`);
  }
}

function listDir(path: string, what: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    throw new FolderError(`Cannot list ${what} ${path}`);
  }
}

function readJson(path: string, what: string): unknown {
  const text = readText(path, what);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new FolderError(`${what} ${path} is not valid JSON: ${(error as Error).message}`);
  }
}

const isDir = (path: string): boolean => existsSync(path) && statSync(path).isDirectory();
const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile();

/**
 * Every `.ts` file under `dir`, keyed `@lib/<path without .ts>`, sorted. Other files are ignored,
 * with a warning each.
 */
function readLib(dir: string, warnings: string[]): Record<string, string> {
  let entries: string[];
  try {
    entries = readdirSync(dir, { recursive: true, encoding: 'utf8' });
  } catch {
    throw new FolderError(`Cannot list lib folder ${dir}`);
  }
  const files = entries.filter((f) => f.endsWith('.ts')).sort();
  for (const f of entries.filter((e) => !e.endsWith('.ts')).sort()) {
    const path = join(dir, f);
    if (!isDir(path))
      warnings.push(`lib/${f.split(sep).join('/')} is ignored: lib modules are .ts files`);
  }
  return Object.fromEntries(
    files.map((f) => [
      `@lib/${f.slice(0, -3).split(sep).join('/')}`,
      readText(join(dir, f), 'lib module'),
    ]),
  );
}

/** The one file named `<prefix>.<ext>` in a case folder; `required` makes its absence an error. */
function caseFile(dir: string, files: string[], prefix: string, required: boolean): string | null {
  const found = files.filter((f) => f.startsWith(`${prefix}.`));
  if (found.length > 1) throw new FolderError(`${dir} holds more than one ${prefix}.* file`);
  if (found.length === 0) {
    if (required) throw new FolderError(`${dir} has no ${prefix}.* file`);
    return null;
  }
  return join(dir, found[0] as string);
}

/** Reads a test folder; `only` keeps one case by name. Throws FolderError on any problem. */
export function readMappingFolder(dir: string, only?: string): MappingFolder {
  if (!isDir(dir)) throw new FolderError(`${dir} is not a folder`);
  const source = readText(join(dir, 'mapping.ts'), 'mapping');
  const ref = mappingJsonSchema.safeParse(readJson(join(dir, 'mapping.json'), 'mapping.json'));
  if (!ref.success) {
    const fields = ref.error.issues.map((i) => i.path.join('.') || '(root)').join(', ');
    throw new FolderError(`mapping.json is invalid: ${fields}`);
  }

  const libDir = join(dir, 'lib');
  const warnings: string[] = [];
  const libModules = isDir(libDir) ? readLib(libDir, warnings) : {};

  const grammarDir = join(dir, 'grammars');
  let grammars: GrammarDocument[] = [];
  if (isDir(grammarDir)) {
    try {
      grammars = readGrammarFolder(grammarDir);
    } catch (error) {
      const message = error instanceof SpurError ? error.message : String(error);
      throw new FolderError(`A grammar in ${grammarDir} is invalid: ${message}`);
    }
  }

  const casesDir = join(dir, 'cases');
  if (!isDir(casesDir)) throw new FolderError(`${dir} has no cases folder`);
  // Every entry but a plain file is a case, so a case folder that cannot be read is reported.
  let names = listDir(casesDir, 'cases folder')
    .filter((name) => !isFile(join(casesDir, name)))
    .sort();
  if (only !== undefined) {
    if (!names.includes(only)) throw new FolderError(`There is no case named ${only}`);
    names = [only];
  }

  const cases = names.map((name): MappingTestCase => {
    const caseDir = join(casesDir, name);
    const files = listDir(caseDir, 'case folder');
    const input = caseFile(caseDir, files, 'input', true) as string;
    const expected = caseFile(caseDir, files, 'expected', false);
    const ctxPath = join(caseDir, 'ctx.json');
    const ctxFixture = existsSync(ctxPath) ? readJson(ctxPath, 'Fixture') : {};
    if (ctxFixture === null) {
      // The library reads null as the empty fixture (a null column); in a file it is a mistake.
      throw new FolderError(`${relative(dir, ctxPath)} must hold a JSON object, not null`);
    }
    const fixture = parseCtxFixture(ctxFixture);
    if (!fixture.ok) {
      const where = relative(dir, ctxPath);
      const fields = fixture.issues.map((i) => `${i.path}: ${i.message}`).join('; ');
      throw new FolderError(`${where} is invalid: ${fields}`);
    }
    return {
      id: name,
      name,
      input: readBytes(input, 'input'),
      expected: expected === null ? null : readBytes(expected, 'expected file'),
      ctxFixture,
    };
  });

  return {
    dir,
    mapping: { source, path: 'mapping.ts', ...ref.data },
    libModules,
    warnings,
    grammars,
    cases,
  };
}
