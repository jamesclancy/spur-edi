import { createHash } from 'node:crypto';
import { type Editype, editypeSchema, SpurError } from '@spur/domain';
import {
  type CodecRegistry,
  codeListLookup,
  createCodecRegistry,
  createFieldValidator,
  hasErrors,
  type Node,
  treeEquals,
} from '@spur/edi-core';
import { type GrammarSource, loadGrammar } from '@spur/grammar';
import type {
  ScriptBundle,
  ScriptLimits,
  ScriptOutputDocument,
  ScriptResult,
  ScriptRuntime,
  ScriptSession,
} from '@spur/ports';
import { z } from 'zod';
import { type CompileDiagnostic, compileMapping } from '../compile.ts';
import { createScriptHost } from '../host.ts';
import { trackReads } from '../sandbox/reads.ts';
import { type DiffDocument, documentsDiff, issueLines } from './diff.ts';
import { parseDocuments } from './documents.ts';
import {
  type CtxFixture,
  fixtureCodeLists,
  fixtureContext,
  fixtureTracking,
  parseCtxFixture,
} from './fixture.ts';
import {
  notUsedRead,
  OutputUsage,
  readsIncomplete,
  requiredNotSet,
  sortWarnings,
  type UsageWarningData,
} from './usage.ts';

// The mapping test bench (REQ-SCR-011, WP-205). It compiles the mapping once (WP-201), opens one
// sandbox session for the whole report (WP-202, WP-529), and for each case parses the input with
// the `from` grammar, runs the mapping with a host built from the case's fixture (WP-204), and
// compares outputs and outcome with what the case expects (Q-227 point 2). It does no blob or
// database I/O: the caller passes bytes and grammars (WP-503).

/** REQ-SCR-003 defaults, used when the caller passes no limits. */
export const TEST_BENCH_DEFAULT_LIMITS: ScriptLimits = {
  memoryBytes: 64 * 1024 * 1024,
  cpuMillis: 5_000,
  stackBytes: 1024 * 1024,
  maxOutputDocuments: 10_000,
  maxChainDepth: 5,
  maxStateWrites: 1_000,
};

/** The tenant id the bench's script host reports in log data; no store is ever reached. */
const TEST_TENANT_ID = '00000000-0000-5000-8000-000000000000';

const messageRef = z.strictObject({ editype: editypeSchema, messageType: z.string().min(1) });

const inputSchema = z.object({
  mapping: z.strictObject({
    source: z.string(),
    /** The entry file name diagnostics and script errors report; defaults to `mapping.ts`. */
    path: z.string().min(1).optional(),
    from: messageRef,
    to: messageRef,
  }),
  libModules: z.record(z.string(), z.string()).optional(),
  cases: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      input: z.instanceof(Uint8Array),
      expected: z.instanceof(Uint8Array).nullable(),
      ctxFixture: z.unknown(),
    }),
  ),
  grammars: z.custom<GrammarSource>((v) => typeof v === 'function', 'must be a grammar source'),
  runtime: z.custom<ScriptRuntime>(
    (v) => typeof (v as Partial<ScriptRuntime> | null)?.open === 'function',
    'must be a ScriptRuntime',
  ),
  limits: z.custom<ScriptLimits>((v) => typeof v === 'object' && v !== null).optional(),
  registry: z.custom<CodecRegistry>((v) => typeof v === 'object' && v !== null).optional(),
});

/** An editype and message type, as `mapping` rows store `from` and `to`. */
export interface MessageRef {
  editype: Editype;
  messageType: string;
}

export interface MappingTestCase {
  id: string;
  name: string;
  input: Uint8Array;
  /** The expected output file; null when the case expects no documents, a skip or a fail. */
  expected: Uint8Array | null;
  /** The context fixture (`ctxFixtureSchema`); validated per case. */
  ctxFixture: unknown;
}

export interface RunMappingTestsOptions {
  mapping: {
    source: string;
    path?: string;
    from: MessageRef;
    to: MessageRef;
  };
  /** `@lib/*` modules by specifier (Q-226). */
  libModules?: Record<string, string>;
  cases: MappingTestCase[];
  grammars: GrammarSource;
  runtime: ScriptRuntime;
  limits?: ScriptLimits;
  /** Codecs; defaults to every edi-core codec. */
  registry?: CodecRegistry;
}

/** The GraphQL `ScriptError` (section 13). */
export const scriptErrorSchema = z.strictObject({
  code: z.string(),
  message: z.string(),
  file: z.string().optional(),
  line: z.number().int().optional(),
  column: z.number().int().optional(),
});
export type TestScriptError = z.infer<typeof scriptErrorSchema>;

/**
 * The GraphQL `ValidationIssue` shape of a usage warning (section 14, WP-205 part 2). Severity is
 * the lower-case WP-004 vocabulary that `packages/graphql` stores and serialises itself.
 */
export const usageWarningSchema = z.strictObject({
  code: z.string(),
  severity: z.enum(['error', 'warning']),
  message: z.string(),
  path: z.string().optional(),
  fieldAddr: z.string().optional(),
});
export type UsageWarning = z.infer<typeof usageWarningSchema>;

/** One case's result: GraphQL `MappingTestCaseResult` with the case id in place of `testCase`. */
export const mappingTestCaseResultSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  passed: z.boolean(),
  diff: z.string().nullable(),
  error: scriptErrorSchema.nullable(),
  /** The produced tree, an array of trees for several documents, null for none or an error. */
  output: z.json().nullable(),
});
export type MappingTestCaseResult = z.infer<typeof mappingTestCaseResultSchema>;

/** The report: GraphQL `MappingTestReport` plus the compile diagnostics. */
export const mappingTestReportSchema = z.strictObject({
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  cases: z.array(mappingTestCaseResultSchema),
  compileErrors: z.array(scriptErrorSchema),
  warnings: z.array(usageWarningSchema),
});
export type MappingTestReport = z.infer<typeof mappingTestReportSchema>;

/** Deterministic UUIDv5-shaped id (REQ-CON-007) for the bench's bundle and artifacts. */
function derivedId(name: string): string {
  const h = createHash('sha1').update(`spur-test-bench|${name}`).digest();
  h[6] = ((h[6] as number) & 0x0f) | 0x50;
  h[8] = ((h[8] as number) & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const diagnosticError = (d: CompileDiagnostic): TestScriptError => ({
  code: d.code,
  message: d.message,
  file: d.file,
  line: d.line,
  column: d.column,
});

const configError = (message: string): TestScriptError => ({ code: 'CONFIG_INVALID', message });

/**
 * Runs every case of a mapping and reports each as passed or failed, with a structural diff or a
 * `ScriptError` (REQ-SCR-011, REQ-SCR-008). Invalid options throw SpurError CONFIG_INVALID
 * (REQ-CON-003); a missing grammar throws GRAMMAR_INVALID, and a session that cannot be opened
 * rejects the report. Everything a case does wrong is in its result, never thrown: a run that
 * rejects (an INTERNAL sandbox fault) is that case's `error`, and the next case runs on the same
 * session, whose worker WP-529 has already replaced. The session is closed in every case.
 */
export async function runMappingTests(options: RunMappingTestsOptions): Promise<MappingTestReport> {
  const parsed = inputSchema.safeParse(options);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(options)'))];
    throw new SpurError('CONFIG_INVALID', `Invalid test bench options: ${fields.join(', ')}`, {
      details: { fields },
    });
  }
  const { mapping, cases, grammars, runtime } = options;
  const path = mapping.path ?? 'mapping.ts';

  const compiled = await compileMapping({
    entry: { path, source: mapping.source },
    ...(options.libModules === undefined ? {} : { libModules: options.libModules }),
  });
  if (!compiled.ok) {
    const compileErrors = compiled.diagnostics.map(diagnosticError);
    return report(
      cases.map((c) => ({
        id: c.id,
        name: c.name,
        passed: false,
        diff: null,
        error: compileErrors[0] as TestScriptError,
        output: null,
      })),
      compileErrors,
    );
  }

  const registry = options.registry ?? createCodecRegistry();
  const from = loadGrammar(mapping.from, grammars).compiled;
  const to = loadGrammar(mapping.to, grammars).compiled;
  const bundle: ScriptBundle = {
    kind: 'mapping',
    mappingVersionId: derivedId(compiled.sourceHash),
    compiledJs: compiled.compiledJs,
    sourceMap: compiled.sourceMap,
    sdkVersion: compiled.sdkVersion,
    sourceHash: compiled.sourceHash,
  };

  let session: ScriptSession | undefined;
  const results: MappingTestCaseResult[] = [];
  // Usage warnings (section 14): every case's reads and to-type outputs count.
  const reads = new Map<string, readonly [string, string]>();
  let readsComplete = true;
  const outputs = new OutputUsage();
  try {
    for (const testCase of cases) {
      const base = { id: testCase.id, name: testCase.name };
      const fixture = parseCtxFixture(testCase.ctxFixture);
      if (!fixture.ok) {
        const fields = fixture.issues.map((i) => `${i.path}: ${i.message}`).join('; ');
        results.push({
          ...base,
          passed: false,
          diff: null,
          error: configError(`Invalid context fixture: ${fields}`),
          output: null,
        });
        continue;
      }
      const ctx = fixture.fixture;
      const validateFields = createFieldValidator({
        codeLists: codeListLookup(fixtureCodeLists(ctx)),
      });

      const input = parseDocuments(testCase.input, from, { registry, validateFields });
      // SPEC-Q-242: a code list the fixture does not supply is not checked; fixture data is
      // inline (Q-227 point 4).
      const inputErrors = input.issues.filter(
        (i) => i.severity === 'error' && i.kind !== 'codeList.missing',
      );
      if (inputErrors.length > 0 || input.trees.length !== 1) {
        const lines = issueLines('input: parse issues', inputErrors);
        if (input.trees.length !== 1) {
          lines.push(`!the input holds ${input.trees.length} documents; a case runs one`);
        }
        results.push({ ...base, passed: false, diff: lines.join('\n'), error: null, output: null });
        continue;
      }

      if (ctx.expect.outcome !== 'ok' && testCase.expected !== null) {
        results.push({
          ...base,
          passed: false,
          diff: null,
          error: configError(
            `A case expecting ${ctx.expect.outcome} has no expected file (Q-227 point 2)`,
          ),
          output: null,
        });
        continue;
      }

      session ??= await runtime.open(options.limits ?? TEST_BENCH_DEFAULT_LIMITS);
      const artifactId = derivedId(`artifact|${testCase.id}`);
      const host = createScriptHost({
        tenantId: TEST_TENANT_ID,
        artifactId,
        config: { codeLists: fixtureCodeLists(ctx) },
        tracking: fixtureTracking(ctx),
        clock: { now: () => new Date(ctx.now) },
        logger: { info: () => {}, warn: () => {} },
      });
      trackReads(host, (tracked) => {
        if (!tracked.complete) readsComplete = false;
        for (const read of tracked.reads) reads.set(`${read[0]}\u0000${read[1]}`, read);
      });
      let result: ScriptResult;
      try {
        result = await session.run(
          bundle,
          {
            artifactId,
            document: {
              editype: mapping.from.editype,
              messageType: mapping.from.messageType,
              tree: input.trees[0],
            },
            context: fixtureContext(ctx),
            chainDepth: 0,
            randomSeed: ctx.randomSeed,
          },
          host,
        );
      } catch (error) {
        results.push({ ...base, passed: false, diff: null, error: runError(error), output: null });
        continue;
      }
      for (const doc of produced(result)) {
        if (doc.editype === mapping.to.editype && doc.messageType === mapping.to.messageType) {
          outputs.add(doc.tree as Node);
        }
      }
      results.push({ ...base, ...judge(result, ctx, testCase.expected, to, registry, mapping.to) });
    }
  } finally {
    await session?.close();
  }
  const warnings = [...requiredNotSet(to, outputs), ...notUsedRead(from, reads.values())];
  if (!readsComplete) warnings.push(readsIncomplete());
  return report(results, [], sortWarnings(warnings));
}

/** A rejected run as the case's error: a SpurError keeps its code, anything else is INTERNAL. */
function runError(error: unknown): TestScriptError {
  if (error instanceof SpurError) return { code: error.code, message: error.message };
  const message = error instanceof Error ? error.message : String(error);
  return { code: 'INTERNAL', message: `The sandbox failed: ${message}` };
}

function report(
  cases: MappingTestCaseResult[],
  compileErrors: TestScriptError[],
  warnings: UsageWarningData[] = [],
): MappingTestReport {
  const passed = cases.filter((c) => c.passed).length;
  return { passed, failed: cases.length - passed, cases, compileErrors, warnings };
}

type Judged = Omit<MappingTestCaseResult, 'id' | 'name'>;

function produced(result: ScriptResult): ScriptOutputDocument[] {
  return [...result.outputs, ...result.emitted];
}

function outputOf(docs: ScriptOutputDocument[]): Node | Node[] | null {
  if (docs.length === 0) return null;
  const trees = docs.map((d) => d.tree as Node);
  return trees.length === 1 ? (trees[0] as Node) : trees;
}

function outcomeText(result: ScriptResult): string {
  const o = result.outcome;
  if (o.kind === 'skip') return `skip: ${o.reason}`;
  if (o.kind === 'fail') return `fail ${o.tenantCode}: ${o.message}`;
  return o.kind;
}

/** Compares one run with what its case expects. */
function judge(
  result: ScriptResult,
  ctx: CtxFixture,
  expectedBytes: Uint8Array | null,
  to: Parameters<typeof parseDocuments>[1],
  registry: CodecRegistry,
  target: MessageRef,
): Judged {
  const docs = produced(result);
  const output = outputOf(docs) as Judged['output'];
  const { outcome } = result;
  if (outcome.kind === 'error') {
    const loc = outcome.location;
    return {
      passed: false,
      diff: null,
      error: {
        code: outcome.code,
        message: outcome.message,
        ...(loc === undefined ? {} : { file: loc.file, line: loc.line, column: loc.column }),
      },
      output: null,
    };
  }

  const want = ctx.expect;
  if (want.outcome !== 'ok') {
    const matches =
      outcome.kind === want.outcome &&
      (outcome.kind !== 'fail' || want.code === undefined || outcome.tenantCode === want.code);
    if (matches) return { passed: true, diff: null, error: null, output };
    const expected =
      want.outcome === 'fail' && want.code !== undefined ? `fail ${want.code}` : want.outcome;
    return {
      passed: false,
      diff: [`@@ outcome @@`, `-${expected}`, `+${outcomeText(result)}`].join('\n'),
      error: null,
      output,
    };
  }
  if (outcome.kind !== 'ok') {
    return {
      passed: false,
      diff: [`@@ outcome @@`, '-ok', `+${outcomeText(result)}`].join('\n'),
      error: null,
      output,
    };
  }

  let expectedTrees: Node[] = [];
  if (expectedBytes !== null) {
    const parsed = parseDocuments(expectedBytes, to, { registry });
    if (hasErrors(parsed.issues)) {
      const errors = parsed.issues.filter((i) => i.severity === 'error');
      return {
        passed: false,
        diff: issueLines('expected: parse issues', errors).join('\n'),
        error: null,
        output,
      };
    }
    expectedTrees = parsed.trees;
  }
  const expected: DiffDocument[] = expectedTrees.map((tree) => ({ ...target, tree }));
  const actual: DiffDocument[] = docs.map((d) => ({
    editype: d.editype,
    messageType: d.messageType,
    tree: d.tree as Node,
  }));
  const equal =
    expected.length === actual.length &&
    expected.every((e, i) => {
      const a = actual[i] as DiffDocument;
      return (
        e.editype === a.editype && e.messageType === a.messageType && treeEquals(e.tree, a.tree)
      );
    });
  if (equal) return { passed: true, diff: null, error: null, output };
  const lines = documentsDiff(expected, actual);
  // The diff covers every difference treeEquals sees; the fallback keeps a failure explained.
  if (lines.length === 0) lines.push('@@ documents @@', '!the trees differ');
  return { passed: false, diff: lines.join('\n'), error: null, output };
}
