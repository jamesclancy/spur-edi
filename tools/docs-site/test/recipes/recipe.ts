// Reads the mapping cookbook's recipe folders (WP-907) and runs them. A recipe folder has the
// `spur mapping test` layout (Q-227 point 3), so a reader can run `spur mapping test` on it:
//   mapping.ts, mapping.json, optional lib/ and grammars/, cases/<name>/input.*, expected.*, ctx.json
// Two optional extras the CLI ignores and this test checks:
//   cases/<name>/routing.json   what the bench does not compare: the receiving partner, business
//                               reference and file name hint of each produced document, and the
//                               documents passed to ctx.chain
//   hooks/<name>/hook.ts        a hook script (REQ-SCR-012), with hooks/<name>/hook.json holding
//                               its kind and test cases
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_SIDE_EFFECT_ITEMS } from '@spur/domain';
import { createCodecRegistry } from '@spur/edi-core';
import { type GrammarDocument, grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import {
  compileMapping,
  createQuickJsRuntime,
  createScriptHost,
  MAX_LOG_ENTRIES,
  MAX_SOURCE_BYTES,
  MAX_STATE_VALUE_BYTES,
} from '@spur/script-runtime';
import {
  fixtureContext,
  type MappingTestCase,
  type MappingTestReport,
  parseCtxFixture,
  parseDocuments,
  runMappingTests,
  TEST_BENCH_DEFAULT_LIMITS,
} from '@spur/script-runtime/test-bench';
import ts from 'typescript';
import { z } from 'zod';

export const RECIPES_DIR = fileURLToPath(
  new URL('../../../../docs/guide/mappings/recipes', import.meta.url),
);
export const MAPPINGS_DIR = dirname(RECIPES_DIR);
export const SDK_TYPES = join(
  dirname(fileURLToPath(import.meta.resolve('@spur/mapping-sdk'))),
  'index.d.ts',
);
const SAMPLES_DIR = dirname(
  fileURLToPath(import.meta.resolve('@spur/grammar-packs/samples/manifest.json')),
);

const messageRef = z.strictObject({ editype: z.string().min(1), messageType: z.string().min(1) });
const mappingJson = z.strictObject({ from: messageRef, to: messageRef });

const routingSchema = z.strictObject({
  documents: z
    .array(
      z.strictObject({
        toPartner: z.string().optional(),
        businessRef: z.string().optional(),
        filenameHint: z.string().optional(),
      }),
    )
    .optional(),
  chained: z
    .array(
      z.strictObject({
        editype: z.string(),
        messageType: z.string(),
        alt: z.string().optional(),
      }),
    )
    .optional(),
});
export type Routing = z.infer<typeof routingSchema>;

const hookJson = z.strictObject({
  kind: z.enum(['outboundFilename', 'routeFilter', 'envelopeOverride']),
  /** The document a route filter or envelope override reads. */
  document: messageRef.optional(),
  cases: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        /** The outbound file a filename hook names. */
        file: z.record(z.string(), z.string()).optional(),
        /** A file under the hook folder, parsed with `document`. */
        input: z.string().optional(),
        ctx: z.unknown().optional(),
        expect: z.union([z.string(), z.boolean(), z.record(z.string(), z.string())]),
      }),
    )
    .min(2),
});

export interface RecipeHook {
  name: string;
  path: string;
  source: string;
  spec: z.infer<typeof hookJson>;
}

export interface RecipeCase extends MappingTestCase {
  routing: Routing | null;
}

export interface Recipe {
  name: string;
  dir: string;
  source: string;
  from: { editype: string; messageType: string };
  to: { editype: string; messageType: string };
  libModules: Record<string, string>;
  grammars: GrammarDocument[];
  cases: RecipeCase[];
  hooks: RecipeHook[];
  /** Every TypeScript file of the recipe by path relative to its folder, sorted. */
  tsFiles: Map<string, string>;
}

const read = (path: string) => readFileSync(path, 'utf8');
const isDir = (path: string) => existsSync(path) && statSync(path).isDirectory();
const list = (dir: string) => (isDir(dir) ? readdirSync(dir).sort() : []);

/** The recipe folder names, sorted. */
export function listRecipes(): string[] {
  return list(RECIPES_DIR).filter((name) => isDir(join(RECIPES_DIR, name)));
}

function caseFile(dir: string, prefix: string): string | null {
  const found = list(dir).filter((f) => f.startsWith(`${prefix}.`));
  if (found.length > 1) throw new Error(`${dir} holds more than one ${prefix}.* file`);
  return found[0] === undefined ? null : join(dir, found[0]);
}

export function readRecipe(name: string): Recipe {
  const dir = join(RECIPES_DIR, name);
  const ref = mappingJson.parse(JSON.parse(read(join(dir, 'mapping.json'))));
  const tsFiles = new Map<string, string>();
  const source = read(join(dir, 'mapping.ts'));
  tsFiles.set('mapping.ts', source);
  const libModules: Record<string, string> = {};
  for (const file of list(join(dir, 'lib')).filter((f) => f.endsWith('.ts'))) {
    const text = read(join(dir, 'lib', file));
    libModules[`@lib/${file.slice(0, -3)}`] = text;
    tsFiles.set(`lib/${file}`, text);
  }
  const grammars = list(join(dir, 'grammars')).map((file) =>
    parseGrammar(read(join(dir, 'grammars', file)), file.endsWith('.json') ? 'json' : 'yaml'),
  );
  const cases = list(join(dir, 'cases')).map((caseName): RecipeCase => {
    const caseDir = join(dir, 'cases', caseName);
    const input = caseFile(caseDir, 'input');
    if (input === null) throw new Error(`${caseDir} has no input file`);
    const expected = caseFile(caseDir, 'expected');
    const ctxPath = join(caseDir, 'ctx.json');
    const routingPath = join(caseDir, 'routing.json');
    return {
      id: caseName,
      name: caseName,
      input: readFileSync(input),
      expected: expected === null ? null : readFileSync(expected),
      ctxFixture: existsSync(ctxPath) ? JSON.parse(read(ctxPath)) : {},
      routing: existsSync(routingPath) ? routingSchema.parse(JSON.parse(read(routingPath))) : null,
    };
  });
  const hooks = list(join(dir, 'hooks')).map((hookName): RecipeHook => {
    const path = `hooks/${hookName}/hook.ts`;
    const hookSource = read(join(dir, path));
    tsFiles.set(path, hookSource);
    const spec = hookJson.parse(JSON.parse(read(join(dir, 'hooks', hookName, 'hook.json'))));
    return { name: hookName, path, source: hookSource, spec };
  });
  return {
    name,
    dir,
    source,
    from: ref.from,
    to: ref.to,
    libModules,
    grammars,
    cases,
    hooks,
    tsFiles: new Map([...tsFiles].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

/** The sample grammars of @spur/grammar-packs, with the manifest's `source` of each. */
export function sampleGrammars(): Array<{ doc: GrammarDocument; source: string }> {
  const manifest = JSON.parse(read(join(SAMPLES_DIR, 'manifest.json'))) as {
    samples: Array<{ path: string; format: 'yaml' | 'json'; source: string }>;
  };
  return manifest.samples.map((s) => ({
    doc: parseGrammar(read(join(SAMPLES_DIR, s.path)), s.format),
    source: s.source,
  }));
}

/** The recipe's own grammars first, then the samples, as `spur mapping test` layers them. */
export function recipeGrammars(recipe: Recipe) {
  const own = recipe.grammars;
  const samples = sampleGrammars()
    .map((s) => s.doc)
    .filter((s) => !own.some((d) => d.editype === s.editype && d.messageType === s.messageType));
  return grammarSource([...own, ...samples]);
}

const runtime = createQuickJsRuntime();

/** Runs the recipe's test cases with the test bench library (WP-205). */
export function runRecipe(recipe: Recipe): Promise<MappingTestReport> {
  return runMappingTests({
    mapping: {
      source: recipe.source,
      from: recipe.from as never,
      to: recipe.to as never,
    },
    libModules: recipe.libModules,
    cases: recipe.cases,
    grammars: recipeGrammars(recipe),
    runtime,
  });
}

const TENANT = '00000000-0000-5000-8000-000000000907';
const ARTIFACT = '00000000-0000-5000-8000-000000000001';

function hostFor(fixture: ReturnType<typeof fixtureOf>) {
  return createScriptHost({
    tenantId: TENANT,
    artifactId: ARTIFACT,
    config: {
      codeLists: Object.entries(fixture.codeLists).map(([code, l]) => ({
        id: code,
        code,
        name: code,
        ...l,
      })),
    },
    tracking: {
      getCounter: async () => null,
      listCounterAllocations: async () => [],
      getState: async (_t: string, namespace: string, key: string) => {
        const value = fixture.state[namespace]?.[key];
        return value === undefined ? null : { namespace, key, value, version: 1 };
      },
    },
    clock: { now: () => new Date(fixture.now) },
    logger: { info: () => {}, warn: () => {} },
  });
}

function fixtureOf(value: unknown) {
  const parsed = parseCtxFixture(value);
  if (!parsed.ok) throw new Error(`invalid fixture: ${JSON.stringify(parsed.issues)}`);
  return parsed.fixture;
}

async function compile(path: string, source: string, libModules: Record<string, string>) {
  const compiled = await compileMapping({ entry: { path, source }, libModules });
  if (!compiled.ok)
    throw new Error(`${path} does not compile: ${compiled.diagnostics[0]?.message}`);
  return {
    mappingVersionId: '00000000-0000-5000-8000-000000000002',
    compiledJs: compiled.compiledJs,
    sourceMap: compiled.sourceMap,
    sdkVersion: compiled.sdkVersion,
    sourceHash: compiled.sourceHash,
  };
}

function parseInput(
  bytes: Uint8Array,
  ref: { editype: string; messageType: string },
  recipe: Recipe,
) {
  const grammar = loadGrammar(ref as never, recipeGrammars(recipe)).compiled;
  const parsed = parseDocuments(bytes, grammar, { registry: createCodecRegistry() });
  if (parsed.trees.length !== 1) throw new Error('the input must hold one document');
  return parsed.trees[0];
}

/** What a case produced that the bench does not compare: its routing.json side. */
export async function routingOf(recipe: Recipe, testCase: RecipeCase): Promise<Routing> {
  const fixture = fixtureOf(testCase.ctxFixture);
  const bundle = await compile('mapping.ts', recipe.source, recipe.libModules);
  const session = await runtime.open(TEST_BENCH_DEFAULT_LIMITS);
  try {
    const result = await session.run(
      { ...bundle, kind: 'mapping' },
      {
        artifactId: ARTIFACT,
        document: {
          editype: recipe.from.editype as never,
          messageType: recipe.from.messageType,
          tree: parseInput(testCase.input, recipe.from, recipe),
        },
        context: fixtureContext(fixture),
        chainDepth: 0,
        randomSeed: fixture.randomSeed,
      },
      hostFor(fixture),
    );
    if (result.outcome.kind !== 'ok') throw new Error(`outcome ${result.outcome.kind}`);
    const pick = <T extends object>(o: T, keys: (keyof T)[]) =>
      Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
    return {
      documents: [...result.outputs, ...result.emitted].map((d) =>
        pick(d, ['toPartner', 'businessRef', 'filenameHint']),
      ),
      chained: result.chained.map((d) => pick(d, ['editype', 'messageType', 'alt'])) as never,
    };
  } finally {
    await session.close();
  }
}

/** Runs one hook case; returns the hook's value, or `{ fail: code }` when it called ctx.fail. */
export async function runHookCase(
  recipe: Recipe,
  hook: RecipeHook,
  testCase: RecipeHook['spec']['cases'][number],
): Promise<unknown> {
  const fixture = fixtureOf(testCase.ctx);
  const bundle = await compile(hook.path, hook.source, recipe.libModules);
  const { kind, document } = hook.spec;
  const file = testCase.file as never as { editype: string; messageType: string } | undefined;
  const tree =
    testCase.input !== undefined && document !== undefined
      ? parseInput(
          readFileSync(join(recipe.dir, 'hooks', hook.name, testCase.input)),
          document,
          recipe,
        )
      : { rec: file?.messageType ?? 'ROOT', f: {} };
  const ref = document ?? file;
  if (ref === undefined) throw new Error(`${hook.name} needs a document or a file`);
  const session = await runtime.open(TEST_BENCH_DEFAULT_LIMITS);
  try {
    const result = await session.run(
      { ...bundle, kind: 'hook' },
      {
        artifactId: ARTIFACT,
        document: { editype: ref.editype as never, messageType: ref.messageType, tree },
        context: fixtureContext(fixture),
        chainDepth: 0,
        randomSeed: fixture.randomSeed,
        hook: { kind, ...(file === undefined ? {} : { file: file as never }) },
      },
      hostFor(fixture),
    );
    if (result.outcome.kind === 'fail') return { fail: result.outcome.tenantCode };
    if (result.outcome.kind !== 'ok') {
      throw new Error(`${hook.name} ${testCase.name}: ${JSON.stringify(result.outcome)}`);
    }
    return result.hookValue;
  } finally {
    await session.close();
  }
}

/**
 * Type-checks every recipe's TypeScript files in one strict program against the public SDK
 * types: `@spur/mapping-sdk` is `packages/mapping-sdk/index.d.ts`, `@lib/x` the recipe's
 * `lib/x.ts`. `overrides` replaces file texts by absolute path. Returns the diagnostics as
 * `file:line TSnnnn message`.
 */
export function typeCheckRecipes(
  recipes: readonly Recipe[],
  overrides: ReadonlyMap<string, string> = new Map(),
): string[] {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023,
    lib: ['lib.es2023.d.ts'],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
    strict: true,
    noUncheckedIndexedAccess: true,
    noImplicitReturns: true,
    noFallthroughCasesInSwitch: true,
    noEmit: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, onError, fresh) => {
    const text = overrides.get(name);
    if (text !== undefined) return ts.createSourceFile(name, text, version, true);
    return getSourceFile(name, version, onError, fresh);
  };
  const recipeOf = (file: string) => recipes.find((r) => file.startsWith(`${r.dir}/`));
  host.resolveModuleNameLiterals = (literals, containingFile) =>
    literals.map((literal) => {
      const name = literal.text;
      const recipe = recipeOf(containingFile);
      let resolved: string | undefined;
      if (name === '@spur/mapping-sdk') resolved = SDK_TYPES;
      else if (name.startsWith('@lib/') && recipe !== undefined) {
        resolved = join(recipe.dir, 'lib', `${name.slice('@lib/'.length)}.ts`);
      }
      if (resolved === undefined || !existsSync(resolved)) return { resolvedModule: undefined };
      return {
        resolvedModule: {
          resolvedFileName: resolved,
          extension: resolved.endsWith('.d.ts') ? ts.Extension.Dts : ts.Extension.Ts,
          isExternalLibraryImport: false,
        },
      };
    });
  const roots = recipes.flatMap((r) => [...r.tsFiles.keys()].map((f) => join(r.dir, f)));
  const program = ts.createProgram(roots, options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const text = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    if (d.file === undefined || d.start === undefined) return `TS${d.code} ${text}`;
    const { line } = d.file.getLineAndCharacterOfPosition(d.start);
    return `${d.file.fileName.slice(RECIPES_DIR.length + 1)}:${line + 1} TS${d.code} ${text}`;
  });
}

/**
 * The fenced code blocks of a page that name a recipe file in their info string
 * (```` ```ts file=mapping.ts ````), by file name.
 */
export function pageCode(markdown: string): Map<string, string> {
  const blocks = new Map<string, string>();
  const fence = /^(`{3,})[^\n`]*\bfile=(\S+)[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm;
  for (const m of markdown.matchAll(fence)) {
    const [, , file, body] = m;
    if (file === undefined || body === undefined) continue;
    if (blocks.has(file)) throw new Error(`the page shows ${file} twice`);
    blocks.set(file, body);
  }
  return blocks;
}

/**
 * Problems between a recipe page and the recipe's TypeScript files (WP-907 AC2): a file the page
 * does not show, a block that differs from its file, a block naming no file of the recipe.
 */
export function pageCodeProblems(markdown: string, files: ReadonlyMap<string, string>): string[] {
  const shown = pageCode(markdown);
  const problems: string[] = [];
  for (const [file, text] of files) {
    const block = shown.get(file);
    if (block === undefined) problems.push(`${file}: not shown on the page`);
    else if (block !== text) problems.push(`${file}: the page shows other code than the file`);
  }
  for (const file of shown.keys()) {
    if (!files.has(file)) problems.push(`${file}: shown on the page but not a file of the recipe`);
  }
  return problems;
}

/** The runtime values the index page's limits table states (WP-907 AC5). */
export const RUNTIME_LIMITS = {
  memoryBytes: TEST_BENCH_DEFAULT_LIMITS.memoryBytes,
  cpuMillis: TEST_BENCH_DEFAULT_LIMITS.cpuMillis,
  stackBytes: TEST_BENCH_DEFAULT_LIMITS.stackBytes,
  maxOutputDocuments: TEST_BENCH_DEFAULT_LIMITS.maxOutputDocuments,
  maxChainDepth: TEST_BENCH_DEFAULT_LIMITS.maxChainDepth,
  maxStateWrites: TEST_BENCH_DEFAULT_LIMITS.maxStateWrites,
  sideEffectItems: MAX_SIDE_EFFECT_ITEMS,
  sourceBytes: MAX_SOURCE_BYTES,
  stateValueBytes: MAX_STATE_VALUE_BYTES,
  logEntries: MAX_LOG_ENTRIES,
};
