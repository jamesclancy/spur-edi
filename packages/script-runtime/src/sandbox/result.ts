import {
  editypeSchema,
  isRemoteFilename,
  MAX_REMOTE_FILENAME_LENGTH,
  SpurError,
} from '@spur/domain';
import { parseTree } from '@spur/edi-core';
import type {
  HookKind,
  ScriptChainedDocument,
  ScriptLimits,
  ScriptOutcome,
  ScriptOutputDocument,
  ScriptResult,
} from '@spur/ports';
import { z } from 'zod';
import { resolveSourceLocation, topSourceLocation } from '../source-map.ts';

// REQ-CON-003, REQ-SCR-005: the prelude's output crosses back once as JSON and is never trusted.

const documentShape = {
  editype: editypeSchema,
  messageType: z.string().min(1),
  tree: z.unknown(),
};
const outputDocument = z.strictObject({
  ...documentShape,
  toPartner: z.string().optional(),
  businessRef: z.string().optional(),
  filenameHint: z.string().optional(),
});
const chainedDocument = z.strictObject({ ...documentShape, alt: z.string().optional() });

const preludeResultSchema = z.strictObject({
  outcome: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('ok') }),
    z.strictObject({ kind: z.literal('skip'), reason: z.string() }),
    z.strictObject({ kind: z.literal('fail'), tenantCode: z.string().min(1), message: z.string() }),
  ]),
  outputs: z.array(outputDocument),
  emitted: z.array(outputDocument),
  chained: z.array(chainedDocument),
  businessRef: z.string().optional(),
  /** Test bench read tracking (WP-205 part 2), checked by `parseTrackedReads`. */
  reads: z.unknown().optional(),
  /** A hook's return (CR-030), checked by `checkHookValue`. */
  hook: z
    .strictObject({
      value: z.unknown().optional(),
      problem: z.string().optional(),
      source: z.string().optional(),
    })
    .optional(),
});

export interface CheckedResult {
  outcome: Extract<ScriptOutcome, { kind: 'ok' | 'skip' | 'fail' }>;
  outputs: ScriptOutputDocument[];
  emitted: ScriptOutputDocument[];
  chained: ScriptChainedDocument[];
  businessRef?: string;
  /** Unchecked; only a read-tracking run reads it, through `parseTrackedReads`. */
  reads?: unknown;
  /** Unchecked; only a hook run reads it, through `checkHookValue`. */
  hook?: { value?: unknown; problem?: string | undefined; source?: string | undefined };
}

export type ErrorOutcome = Extract<ScriptOutcome, { kind: 'error' }>;

const mappingError = (message: string): ErrorOutcome => ({
  kind: 'error',
  code: 'MAPPING_ERROR',
  message,
});

/**
 * Parses and checks the prelude's JSON: shape (Zod), document limits (Q-228), chained documents
 * against the host's own count of `ctx.chain` calls, and every tree (`parseTree`). Messages name
 * locations, never values.
 */
export function checkPreludeResult(
  json: string,
  limits: ScriptLimits,
  chainDepth: number,
  acceptedChains: number,
): CheckedResult | ErrorOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return mappingError('The SDK prelude returned text that is not JSON');
  }
  const parsed = preludeResultSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const at = issue === undefined ? '' : ` at ${issue.path.map(String).join('.') || '(root)'}`;
    return mappingError(`The SDK prelude returned an invalid result${at}`);
  }
  const result = parsed.data;
  // SPEC-Q-246: chained documents count towards maxOutputDocuments too.
  const documents = result.outputs.length + result.emitted.length + result.chained.length;
  if (documents > limits.maxOutputDocuments) {
    return {
      kind: 'error',
      code: 'MAPPING_LIMIT',
      message: `The mapping produced ${documents} output documents, more than ${limits.maxOutputDocuments} (limit maxOutputDocuments)`,
    };
  }
  if (result.chained.length > 0 && chainDepth >= limits.maxChainDepth) {
    return {
      kind: 'error',
      code: 'MAPPING_LIMIT',
      message: `ctx.chain at chain depth ${chainDepth} exceeds the limit of ${limits.maxChainDepth} (limit maxChainDepth)`,
    };
  }
  // The script can forge the whole result (the seal does not hold in QuickJS, see README): every
  // chained document must match a `ctx.chain` call the host saw and accepted on the bridge.
  if (result.chained.length > acceptedChains) {
    return mappingError(
      `The mapping returned ${result.chained.length} chained documents but ctx.chain reported ${acceptedChains}`,
    );
  }
  const lists = [
    ['outputs', result.outputs],
    ['emitted', result.emitted],
    ['chained', result.chained],
  ] as const;
  for (const [list, docs] of lists) {
    for (const [index, doc] of docs.entries()) {
      try {
        doc.tree = parseTree(doc.tree);
      } catch (error) {
        const detail = error instanceof SpurError ? `: ${error.message}` : '';
        return mappingError(`The mapping returned an invalid tree in ${list}[${index}]${detail}`);
      }
    }
  }
  return result as CheckedResult;
}

/**
 * `checkPreludeResult` for a hook run (CR-030, SPEC-Q-390): a hook makes no documents, so a result
 * with any is `MAPPING_ERROR`, never a document limit.
 */
export function checkHookResult(
  json: string,
  limits: ScriptLimits,
  chainDepth: number,
  acceptedChains: number,
): CheckedResult | ErrorOutcome {
  const checked = checkPreludeResult(
    json,
    {
      ...limits,
      maxOutputDocuments: Number.MAX_SAFE_INTEGER,
      maxChainDepth: Number.MAX_SAFE_INTEGER,
    },
    chainDepth,
    acceptedChains,
  );
  if (!('outputs' in checked)) return checked;
  if (checked.outputs.length + checked.emitted.length + checked.chained.length > 0) {
    return mappingError('A hook returned documents; hooks make no documents (CR-030)');
  }
  return checked;
}

/** What the sandbox reported about an uncaught error; every field may be missing. */
export interface ThrownError {
  name?: string | undefined;
  message?: string | undefined;
  stack?: string | undefined;
  code?: string | undefined;
}

const MEMORY_MESSAGES = new Set(['out of memory', 'string too long', 'invalid array length']);
const MAX_MESSAGE = 1_000;
const STACK_ERRORS = new Set(['InternalError', 'RangeError', 'SyntaxError']);

/** True for QuickJS's own memory and stack errors (Q-228: both `MAPPING_MEMORY`). */
export function memoryBreach(thrown: ThrownError): 'memory' | 'stack' | undefined {
  // QuickJS's parser reports its own stack check as a SyntaxError (deeply nested eval source).
  if (thrown.message === 'stack overflow' && STACK_ERRORS.has(thrown.name ?? '')) return 'stack';
  if (thrown.name !== 'InternalError' && thrown.name !== 'RangeError') return undefined;
  return MEMORY_MESSAGES.has(thrown.message ?? '') ? 'memory' : undefined;
}

export const memoryOutcome = (kind: 'memory' | 'stack', limit: number): ErrorOutcome => ({
  kind: 'error',
  code: 'MAPPING_MEMORY',
  message:
    kind === 'stack'
      ? `The mapping exceeded the stack limit of ${limit} bytes (limit stackBytes)`
      : `The mapping exceeded the memory limit of ${limit} bytes (limit memoryBytes)`,
});

/** Where in the TypeScript source an error was thrown, when its stack and the map tell. */
export function thrownLocation(
  thrown: ThrownError,
  sourceMap: string | undefined,
): ErrorOutcome['location'] {
  if (thrown.stack === undefined || sourceMap === undefined) return undefined;
  try {
    return topSourceLocation(sourceMap, thrown.stack) ?? undefined;
  } catch {
    // An unreadable source map loses the location, not the outcome.
    return undefined;
  }
}

/**
 * An uncaught script error: `FIELD_MISSING` or `MAPPING_LIMIT` when the SDK raised them, otherwise
 * `MAPPING_ERROR`, located through the source map (REQ-SCR-008).
 */
export function thrownOutcome(
  thrown: ThrownError,
  sourceMap: string | undefined,
  limits: ScriptLimits,
): ErrorOutcome {
  const breach = memoryBreach(thrown);
  if (breach !== undefined) {
    return memoryOutcome(breach, breach === 'stack' ? limits.stackBytes : limits.memoryBytes);
  }
  const code =
    thrown.code === 'FIELD_MISSING' || thrown.code === 'MAPPING_LIMIT'
      ? thrown.code
      : 'MAPPING_ERROR';
  const text = [thrown.name, thrown.message].filter((s) => s !== undefined && s !== '').join(': ');
  const message = (text === '' ? 'The mapping threw a value that is not an Error' : text).slice(
    0,
    MAX_MESSAGE,
  );
  const location = thrownLocation(thrown, sourceMap);
  return location === undefined
    ? { kind: 'error', code, message }
    : { kind: 'error', code, message, location };
}

/** The longest hook function source the host searches the bundle for (the prelude's cap too). */
export const MAX_HOOK_SOURCE = 65_536;

/** Q-387: an X12 envelope field address, segment id and two-digit position (`ISA06`). */
export const X12_ADDRESS = /^[A-Z][A-Z0-9]{1,2}[0-9]{2}$/;
/**
 * Q-387: an EDIFACT envelope field address: segment, optional composite and element, joined by
 * dots (`UNB.S002.0004`, `UNB.0026`).
 */
export const EDIFACT_ADDRESS = /^[A-Z][A-Z0-9]{2}(?:\.[A-Z][0-9]{3})?\.[0-9]{4}$/;

const isAddress = (key: string): boolean => X12_ADDRESS.test(key) || EDIFACT_ADDRESS.test(key);

const filenameValue = z.string().refine(isRemoteFilename);
const filterValue = z.boolean();
// Zod's record drops a `__proto__` key without checking it, so the keys are checked first.
const overrideValue = z
  .custom<object>(
    (v) =>
      typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).every(isAddress),
  )
  .pipe(z.record(z.string().refine(isAddress), z.string()));

const VALUE_RULES: Record<HookKind, { schema: z.ZodType; rule: string }> = {
  outboundFilename: {
    schema: filenameValue,
    rule: `a valid remote filename (non-empty, at most ${MAX_REMOTE_FILENAME_LENGTH} characters, none of / \\ : * ? " < > | or control characters)`,
  },
  routeFilter: { schema: filterValue, rule: 'true or false' },
  envelopeOverride: {
    schema: overrideValue,
    rule: 'a plain object from envelope field addresses (X12 like ISA06, EDIFACT like UNB.S002.0004) to strings',
  },
};

/**
 * REQ-SCR-008: where the hook function returns, in the TypeScript source. `source` is the
 * function's own text (`Function.prototype.toString` in the sandbox), found in the compiled
 * bundle and mapped through the source map: its `return` when it has exactly one, the expression
 * of an arrow function without one, otherwise the function itself. Undefined when the text is
 * not in the bundle or the map has no position for it.
 */
export function hookLocation(
  source: string | undefined,
  compiledJs: string,
  sourceMap: string | undefined,
): ErrorOutcome['location'] {
  if (
    source === undefined ||
    source === '' ||
    source.length > MAX_HOOK_SOURCE ||
    sourceMap === undefined
  ) {
    return undefined;
  }
  const start = compiledJs.indexOf(source);
  if (start < 0) return undefined;
  const returns = [...source.matchAll(/\breturn\b/g)];
  let offset = 0;
  if (returns.length === 1) offset = returns[0]?.index ?? 0;
  else if (returns.length === 0) {
    const arrow = source.indexOf('=>');
    if (arrow >= 0) offset = arrow + 2 + (/^\s*/.exec(source.slice(arrow + 2))?.[0].length ?? 0);
  }
  const at = start + offset;
  const lineStart = compiledJs.lastIndexOf('\n', at - 1) + 1;
  let line = 1;
  for (let i = compiledJs.indexOf('\n'); i >= 0 && i < at; i = compiledJs.indexOf('\n', i + 1)) {
    line += 1;
  }
  try {
    return resolveSourceLocation(sourceMap, { line, column: at - lineStart + 1 }) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * CR-030 "Limits": checks a hook's return value against its kind, in the host. The prelude's
 * type check is not trusted. A value that fails is `MAPPING_ERROR` naming the hook kind and the
 * rule, never the value, located at the hook's `return` when the source map tells.
 */
export function checkHookValue(
  kind: HookKind,
  hook: CheckedResult['hook'],
  bundle: { compiledJs: string; sourceMap?: string | undefined },
): { value: NonNullable<ScriptResult['hookValue']> } | ErrorOutcome {
  const located = (message: string): ErrorOutcome => {
    const location = hookLocation(hook?.source, bundle.compiledJs, bundle.sourceMap);
    return location === undefined ? mappingError(message) : { ...mappingError(message), location };
  };
  if (hook === undefined)
    return mappingError(`The SDK prelude returned no value for the ${kind} hook`);
  const { schema, rule } = VALUE_RULES[kind];
  if (hook.problem !== undefined) {
    return located(`The ${kind} hook returned ${hook.problem}; it must return ${rule}`);
  }
  const parsed = schema.safeParse(hook.value);
  if (!parsed.success) return located(`The ${kind} hook returned a value that is not ${rule}`);
  return { value: parsed.data as NonNullable<ScriptResult['hookValue']> };
}
