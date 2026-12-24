import { editypeSchema, SpurError } from '@spur/domain';
import { parseTree } from '@spur/edi-core';
import type {
  ScriptChainedDocument,
  ScriptLimits,
  ScriptOutcome,
  ScriptOutputDocument,
} from '@spur/ports';
import { z } from 'zod';
import { topSourceLocation } from '../source-map.ts';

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
});

export interface CheckedResult {
  outcome: Extract<ScriptOutcome, { kind: 'ok' | 'skip' | 'fail' }>;
  outputs: ScriptOutputDocument[];
  emitted: ScriptOutputDocument[];
  chained: ScriptChainedDocument[];
  businessRef?: string;
  /** Unchecked; only a read-tracking run reads it, through `parseTrackedReads`. */
  reads?: unknown;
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

/**
 * An uncaught script error: `FIELD_MISSING` or `MAPPING_LIMIT` when the SDK raised them, otherwise
 * `MAPPING_ERROR`, located through the source map (REQ-SCR-008).
 */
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
