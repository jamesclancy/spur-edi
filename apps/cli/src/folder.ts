import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { editypeSchema, SpurError } from '@spur/domain';
import { type GrammarDocument, parseGrammar } from '@spur/grammar';
import { type MappingTestCase, parseCtxFixture } from '@spur/script-runtime/test-bench';
import { z } from 'zod';
import { grammarFormat } from './packs.ts';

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

/**
 * What a path is. Only a path with no directory entry at all is `absent`: a dangling symlink, a
 * symlink loop or an entry that cannot be stat'ed is `unreadable`, never treated as missing.
 */
type Kind = 'absent' | 'dir' | 'file' | 'other' | 'unreadable';
function kindOf(path: string): Kind {
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    return 'unreadable';
  }
  try {
    const stat = statSync(path);
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other';
  } catch {
    return 'unreadable';
  }
}

/** True for a readable folder, false when nothing is there; anything else is a FolderError. */
function optionalDir(path: string, what: string): boolean {
  const kind = kindOf(path);
  if (kind === 'absent') return false;
  if (kind === 'dir') return true;
  throw new FolderError(`${what} ${path} is not a readable folder`);
}

/**
 * Every `.ts` file under `dir`, keyed `@lib/<path without .ts>`, sorted. Other files are ignored,
 * with a warning each.
 */
function readLib(dir: string, warnings: string[]): Record<string, string> {
  const modules: Array<[string, string]> = [];
  // Real paths of the folders being read, so a symlink back into one is skipped, not followed.
  const open = new Set<string>();
  const walk = (folder: string, rel: string) => {
    const real = realpathSync(folder);
    open.add(real);
    let entries: Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      throw new FolderError(`Cannot list lib folder ${folder}`);
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(folder, entry.name);
      const name = rel === '' ? entry.name : `${rel}/${entry.name}`;
      const kind = kindOf(path);
      if (kind === 'dir') {
        if (open.has(realpathSync(path))) {
          warnings.push(`lib/${name} is skipped: it links back to a folder being read`);
        } else {
          walk(path, name);
        }
      } else if (entry.name.endsWith('.ts')) {
        // A dangling or looping link named *.ts is a module that cannot be read.
        modules.push([`@lib/${name.slice(0, -3)}`, readText(path, 'lib module')]);
      } else {
        warnings.push(`lib/${name} is ignored: lib modules are .ts files`);
      }
    }
    open.delete(real);
  };
  walk(dir, '');
  return Object.fromEntries(modules.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Every YAML or JSON grammar file of a folder (not recursive), sorted by file name. */
function readGrammars(dir: string, warnings: string[]): GrammarDocument[] {
  return listDir(dir, 'grammars folder')
    .sort()
    .flatMap((file) => {
      const format = grammarFormat(file);
      if (format === null) {
        warnings.push(`grammars/${file} is ignored: grammar files are .yaml, .yml or .json`);
        return [];
      }
      const text = readText(join(dir, file), 'grammar');
      try {
        return [parseGrammar(text, format)];
      } catch (error) {
        const message = error instanceof SpurError ? error.message : String(error);
        throw new FolderError(`Grammar ${join(dir, file)} is invalid: ${message}`);
      }
    });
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
  if (kindOf(dir) !== 'dir') throw new FolderError(`${dir} is not a folder`);
  const source = readText(join(dir, 'mapping.ts'), 'mapping');
  const ref = mappingJsonSchema.safeParse(readJson(join(dir, 'mapping.json'), 'mapping.json'));
  if (!ref.success) {
    const fields = ref.error.issues.map((i) => i.path.join('.') || '(root)').join(', ');
    throw new FolderError(`mapping.json is invalid: ${fields}`);
  }

  const libDir = join(dir, 'lib');
  const warnings: string[] = [];
  const libModules = optionalDir(libDir, 'lib folder') ? readLib(libDir, warnings) : {};

  const grammarDir = join(dir, 'grammars');
  const grammars = optionalDir(grammarDir, 'grammars folder')
    ? readGrammars(grammarDir, warnings)
    : [];

  const casesDir = join(dir, 'cases');
  if (!optionalDir(casesDir, 'cases folder')) throw new FolderError(`${dir} has no cases folder`);
  // Every entry but a readable plain file is a case, so a case that cannot be read is reported.
  let names = listDir(casesDir, 'cases folder')
    .filter((name) => kindOf(join(casesDir, name)) !== 'file')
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
    // Present when the folder lists it, so a ctx.json that cannot be read is an error, not absent.
    const ctxPath = join(caseDir, 'ctx.json');
    const ctxFixture = files.includes('ctx.json') ? readJson(ctxPath, 'Fixture') : {};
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
