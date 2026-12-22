import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { SpurError } from '@spur/domain';
import { type BuildFailure, build, type Message, type Plugin } from 'esbuild';
import {
  LIB_PREFIX,
  MAX_SOURCE_BYTES,
  SCRIPT_EXPORTS_GLOBAL,
  SCRIPT_FILENAME,
  SDK_BINDING_GLOBAL,
  SDK_SPECIFIER,
  SDK_VERSION,
} from './abi.ts';
import { parseCompileInput } from './schema.ts';

/** A compile error in the mapping source; lines and columns are 1-based (REQ-SCR-008). */
export interface CompileDiagnostic {
  code: 'MAPPING_ERROR';
  message: string;
  file: string;
  line: number;
  column: number;
}

export interface CompileWarning {
  message: string;
  file?: string;
  line?: number;
  column?: number;
}

/** Fills `compiledJs`, `sourceMap`, `sdkVersion` and `sourceHash` of the bundle ports. */
export interface CompileSuccess {
  ok: true;
  compiledJs: string;
  sourceMap: string;
  sdkVersion: string;
  sourceHash: string;
  warnings: CompileWarning[];
}

export interface CompileFailure {
  ok: false;
  diagnostics: CompileDiagnostic[];
}

export type CompileResult = CompileSuccess | CompileFailure;

// esbuild namespaces for the virtual files; nothing is read from disk. The entry and the lib
// modules live in separate namespaces, so neither can stand in for the other.
const ENTRY_NS = 'spur-entry';
const LIB_NS = 'spur-lib';
const SDK_NS = 'spur-sdk';
const NAMESPACES = [ENTRY_NS, LIB_NS, SDK_NS];

/**
 * esbuild resolves only literal `require("x")` calls; `require?.("x")`, `const r = require` or
 * `typeof require` pass through untouched. Every free `require` is therefore replaced by this
 * marker and each marker in the output is reported at its source position.
 */
const FREE_REQUIRE_MARKER = '__spur_free_require__';

/** The SDK module as the script sees it: the host binding, read from the ABI global. */
const SDK_MODULE = `module.exports = globalThis.${SDK_BINDING_GLOBAL};\n`;

/** Q-217 point 8: lower-case hex SHA-256 of the mapping source. */
export function sourceHash(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex');
}

/**
 * Compiles a tenant mapping to one ES2023 script plus a source map (REQ-SCR-001). Errors in the
 * mapping come back as diagnostics; only internal faults throw (SpurError INTERNAL). Invalid input
 * throws SpurError CONFIG_INVALID (REQ-CON-003).
 */
export async function compileMapping(input: unknown): Promise<CompileResult> {
  const { entry, libModules = {} } = parseCompileInput(input);
  const libs = new Map<string, string>(Object.entries(libModules));

  // REQ-SEC-007: oversize files are rejected before esbuild sees them.
  const oversize: CompileDiagnostic[] = [];
  const all: Array<[string, string]> = [[entry.path, entry.source], ...libs];
  for (const [file, source] of all) {
    const bytes = Buffer.byteLength(source, 'utf8');
    if (bytes > MAX_SOURCE_BYTES) {
      oversize.push(
        diagnostic(file, 1, 1, `${file} is ${bytes} bytes; the limit is ${MAX_SOURCE_BYTES} bytes`),
      );
    }
  }
  if (oversize.length > 0) return { ok: false, diagnostics: oversize };

  let result: Awaited<ReturnType<typeof build>>;
  try {
    result = await build({
      entryPoints: [entry.path],
      absWorkingDir: '/',
      outfile: `/${SCRIPT_FILENAME}`,
      write: false,
      bundle: true,
      format: 'iife',
      globalName: SCRIPT_EXPORTS_GLOBAL,
      platform: 'neutral',
      target: 'es2023',
      charset: 'utf8',
      legalComments: 'none',
      sourcemap: 'external',
      sourcesContent: true,
      logLevel: 'silent',
      // Imports that are kept for their side effects still go through the allowlist.
      tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
      // A non-literal `import(x)` cannot be checked, so it is an error.
      logOverride: { 'unsupported-dynamic-import': 'error' },
      define: { require: FREE_REQUIRE_MARKER },
      plugins: [allowlistPlugin(entry, libs)],
    });
  } catch (error) {
    if (isBuildFailure(error)) {
      return { ok: false, diagnostics: error.errors.map((m) => toDiagnostic(m, entry.path)) };
    }
    throw new SpurError('INTERNAL', 'The mapping compiler failed unexpectedly', { cause: error });
  }

  const outputs = result.outputFiles ?? [];
  const js = outputs.find((f) => f.path.endsWith('.js'));
  const map = outputs.find((f) => f.path.endsWith('.js.map'));
  if (js === undefined || map === undefined) {
    throw new SpurError('INTERNAL', 'The mapping compiler produced no script or source map');
  }
  const requires = freeRequireDiagnostics(js.text, map.text, entry, libs);
  if (requires.length > 0) return { ok: false, diagnostics: requires };
  return {
    ok: true,
    compiledJs: js.text,
    sourceMap: cleanSourceMap(map.text),
    sdkVersion: SDK_VERSION,
    sourceHash: sourceHash(entry.source),
    warnings: result.warnings.map((m) => toWarning(m)),
  };
}

function allowlistPlugin(entry: MappingFile, libs: ReadonlyMap<string, string>): Plugin {
  return {
    name: 'spur-import-allowlist',
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return { path: entry.path, namespace: ENTRY_NS };
        const specifier = args.path;
        if (args.kind === 'dynamic-import') {
          return refuse(`Dynamic import("${specifier}") is not allowed in a mapping`);
        }
        if (specifier === SDK_SPECIFIER) return { path: SDK_SPECIFIER, namespace: SDK_NS };
        const lib = resolveLibSpecifier(specifier, args.importer, args.namespace);
        if (lib !== undefined) {
          if (libs.has(lib)) return { path: lib, namespace: LIB_NS };
          return refuse(`Module "${lib}" is not among the supplied ${LIB_PREFIX}* modules`);
        }
        return refuse(
          `Import of "${specifier}" is not allowed; a mapping may import only ${SDK_SPECIFIER} and ${LIB_PREFIX}* modules`,
        );
      });
      b.onLoad({ filter: /.*/, namespace: ENTRY_NS }, () => ({
        contents: entry.source,
        loader: 'ts',
      }));
      b.onLoad({ filter: /.*/, namespace: LIB_NS }, (args) => ({
        contents: libs.get(args.path) ?? '',
        loader: 'ts',
      }));
      b.onLoad({ filter: /.*/, namespace: SDK_NS }, () => ({ contents: SDK_MODULE, loader: 'js' }));
    },
  };
}

interface MappingFile {
  path: string;
  source: string;
}

/**
 * The `@lib/*` module a specifier names: an `@lib/` specifier itself, or a relative path from
 * inside a lib module that stays under `@lib/`. Anything else is undefined.
 */
function resolveLibSpecifier(
  specifier: string,
  importer: string,
  namespace: string,
): string | undefined {
  if (specifier.startsWith(LIB_PREFIX)) return specifier;
  const relative = specifier.startsWith('./') || specifier.startsWith('../');
  if (!relative || namespace !== LIB_NS) return undefined;
  const joined = posix.join(posix.dirname(importer), specifier).replace(/\.(ts|js)$/, '');
  return joined.startsWith(LIB_PREFIX) ? joined : undefined;
}

const LITERAL_REQUIRE = /^require\s*\(\s*(['"`])([^'"`]*)\1\s*\)/;

/**
 * One diagnostic per free `require` reference, found through the marker in the output and mapped
 * back through the source map. A marker that cannot be placed is still reported (fail closed).
 */
function freeRequireDiagnostics(
  js: string,
  sourceMap: string,
  entry: MappingFile,
  libs: ReadonlyMap<string, string>,
): CompileDiagnostic[] {
  const diagnostics: CompileDiagnostic[] = [];
  const map = new TraceMap(sourceMap);
  js.split('\n').forEach((text, index) => {
    for (let at = text.indexOf(FREE_REQUIRE_MARKER); at >= 0; ) {
      const original = originalPositionFor(map, { line: index + 1, column: at });
      const file = original.source === null ? entry.path : stripNamespace(original.source);
      const line = original.line ?? 1;
      const column = original.column ?? 0;
      const source = file === entry.path ? entry.source : (libs.get(file) ?? '');
      const rest = (source.split('\n')[line - 1] ?? '').slice(column);
      const literal = LITERAL_REQUIRE.exec(rest);
      const message =
        literal === null
          ? 'require is not available in a mapping; import @lib/* modules instead'
          : `require("${literal[2]}") is not allowed in a mapping`;
      diagnostics.push(diagnostic(file, line, column + 1, message));
      at = text.indexOf(FREE_REQUIRE_MARKER, at + FREE_REQUIRE_MARKER.length);
    }
  });
  return diagnostics;
}

const refuse = (text: string) => ({ errors: [{ text }] });

function isBuildFailure(error: unknown): error is BuildFailure {
  return (
    error instanceof Error &&
    Array.isArray((error as Partial<BuildFailure>).errors) &&
    Array.isArray((error as Partial<BuildFailure>).warnings)
  );
}

function diagnostic(file: string, line: number, column: number, message: string) {
  return { code: 'MAPPING_ERROR' as const, message, file, line, column };
}

/** esbuild file names carry the namespace: `spur-source:mapping.ts`. */
function stripNamespace(file: string): string {
  for (const ns of NAMESPACES) {
    if (file.startsWith(`${ns}:`)) return file.slice(ns.length + 1);
  }
  return file;
}

/** esbuild columns are 0-based UTF-8 byte offsets; diagnostics use 1-based UTF-16 code units. */
function characterColumn(lineText: string, byteColumn: number): number {
  const prefix = Buffer.from(lineText, 'utf8').subarray(0, byteColumn).toString('utf8');
  return prefix.length + 1;
}

function toDiagnostic(message: Message, entryPath: string): CompileDiagnostic {
  const loc = message.location;
  if (loc === null) return diagnostic(entryPath, 1, 1, message.text);
  return diagnostic(
    stripNamespace(loc.file),
    loc.line,
    characterColumn(loc.lineText, loc.column),
    message.text,
  );
}

function toWarning(message: Message): CompileWarning {
  const loc = message.location;
  if (loc === null) return { message: message.text };
  return {
    message: message.text,
    file: stripNamespace(loc.file),
    line: loc.line,
    column: characterColumn(loc.lineText, loc.column),
  };
}

/** Rewrites the namespaced source names back to the mapping's own file names. */
function cleanSourceMap(text: string): string {
  const map = JSON.parse(text) as { sources: string[] };
  map.sources = map.sources.map(stripNamespace);
  return JSON.stringify(map);
}
