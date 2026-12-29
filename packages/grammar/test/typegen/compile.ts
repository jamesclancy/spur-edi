// Compiles fixture mappings against @spur/mapping-sdk and generated declarations held in memory,
// with the repository's strict settings (style of packages/mapping-sdk/test/compile.test.ts).
import ts from 'typescript';

const here = new URL('.', import.meta.url).pathname;
const root = new URL('../..', import.meta.url).pathname;
export const GENERATED = `${here}fixtures/__generated__.d.ts`;

function readCompilerOptions(): ts.CompilerOptions {
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath) throw new Error('tsconfig.json not found');
  const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root);
  // Check the generated declaration file too; the base config skips declaration files.
  return { ...parsed.options, skipLibCheck: false, noEmit: true };
}

// Read once: every compile in a test file uses the same settings.
const options = readCompilerOptions();

/**
 * Parsed source files by name, shared by every compile in a test file: the 70 standard library and
 * SDK declarations, and the fixtures. Parsing them again for each program took about half of each
 * compile, 2 to 3 s a compile under coverage on a loaded CI runner. A parsed file depends only on its
 * text and the options, which never change here, and programs may share it, as the language service
 * does. Each program still type-checks every file, the declarations included. The generated file
 * differs per call and is never cached.
 */
const parsed = new Map<string, ts.SourceFile>();

export interface CompileResult {
  readonly options: ts.CompilerOptions;
  readonly errors: string[];
}

/** Type-checks `fixtures` (names under fixtures/) with `generated` as one more source file. */
export function compileWith(generated: string, fixtures: readonly string[]): CompileResult {
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, onError, fresh) => {
    if (name === GENERATED) return ts.createSourceFile(name, generated, version, true);
    const known = fresh ? undefined : parsed.get(name);
    if (known !== undefined) return known;
    const file = getSourceFile(name, version, onError, fresh);
    if (file !== undefined) parsed.set(name, file);
    return file;
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => name === GENERATED || fileExists(name);
  const program = ts.createProgram(
    [GENERATED, ...fixtures.map((f) => `${here}fixtures/${f}`)],
    options,
    host,
  );
  const errors = ts.getPreEmitDiagnostics(program).map((d) => {
    const text = ts.flattenDiagnosticMessageText(d.messageText, '\n');
    if (!d.file || d.start === undefined) return `TS${d.code} ${text}`;
    const { line } = d.file.getLineAndCharacterOfPosition(d.start);
    return `${d.file.fileName}:${line + 1} TS${d.code} ${text}`;
  });
  return { options, errors };
}
