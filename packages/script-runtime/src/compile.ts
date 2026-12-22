import { createHash } from 'node:crypto';
import { posix } from 'node:path';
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

// esbuild namespaces for the virtual files; nothing is read from disk.
const SOURCE_NS = 'spur-source';
const SDK_NS = 'spur-sdk';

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
  const files = new Map<string, string>([[entry.path, entry.source]]);
  for (const [specifier, source] of Object.entries(libModules)) files.set(specifier, source);

  // REQ-SEC-007: oversize files are rejected before esbuild sees them.
  const oversize: CompileDiagnostic[] = [];
  for (const [file, source] of files) {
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
      // A non-literal `import(x)` or `require(x)` cannot be checked, so it is an error.
      logOverride: {
        'unsupported-dynamic-import': 'error',
        'unsupported-require-call': 'error',
        'unsupported-require-resolve': 'error',
      },
      plugins: [allowlistPlugin(entry.path, files)],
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
  return {
    ok: true,
    compiledJs: js.text,
    sourceMap: cleanSourceMap(map.text),
    sdkVersion: SDK_VERSION,
    sourceHash: sourceHash(entry.source),
    warnings: result.warnings.map((m) => toWarning(m)),
  };
}

function allowlistPlugin(entryPath: string, files: ReadonlyMap<string, string>): Plugin {
  return {
    name: 'spur-import-allowlist',
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return { path: entryPath, namespace: SOURCE_NS };
        const specifier = args.path;
        if (args.kind === 'dynamic-import') {
          return refuse(`Dynamic import("${specifier}") is not allowed in a mapping`);
        }
        if (args.kind === 'require-call' || args.kind === 'require-resolve') {
          return refuse(`require("${specifier}") is not allowed in a mapping`);
        }
        const lib = resolveLibSpecifier(specifier, args.importer);
        if (specifier === SDK_SPECIFIER) return { path: SDK_SPECIFIER, namespace: SDK_NS };
        if (lib !== undefined) {
          if (files.has(lib) && lib !== entryPath) return { path: lib, namespace: SOURCE_NS };
          return refuse(`Module "${lib}" is not among the supplied ${LIB_PREFIX}* modules`);
        }
        return refuse(
          `Import of "${specifier}" is not allowed; a mapping may import only ${SDK_SPECIFIER} and ${LIB_PREFIX}* modules`,
        );
      });
      b.onLoad({ filter: /.*/, namespace: SOURCE_NS }, (args) => ({
        contents: files.get(args.path) ?? '',
        loader: 'ts',
      }));
      b.onLoad({ filter: /.*/, namespace: SDK_NS }, () => ({ contents: SDK_MODULE, loader: 'js' }));
    },
  };
}

/**
 * The `@lib/*` module a specifier names: an `@lib/` specifier itself, or a relative path from
 * inside a lib module that stays under `@lib/`. Anything else is undefined.
 */
function resolveLibSpecifier(specifier: string, importer: string): string | undefined {
  if (specifier.startsWith(LIB_PREFIX)) return specifier;
  const relative = specifier.startsWith('./') || specifier.startsWith('../');
  if (!relative || !importer.startsWith(LIB_PREFIX)) return undefined;
  const joined = posix.join(posix.dirname(importer), specifier).replace(/\.(ts|js)$/, '');
  return joined.startsWith(LIB_PREFIX) ? joined : undefined;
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
  for (const ns of [SOURCE_NS, SDK_NS]) {
    if (file.startsWith(`${ns}:`)) return file.slice(ns.length + 1);
  }
  return file;
}

/** esbuild columns are 0-based UTF-8 byte offsets; diagnostics use 1-based characters. */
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
