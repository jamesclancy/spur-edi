// Grammar loader front door (REQ-GRM-001): every grammar, YAML or JSON, is checked
// against schema/grammar.v1.json here. Pure: no I/O (REQ-CON-002).
import { SpurError } from '@spur/domain';
import type { ErrorObject } from 'ajv/dist/2020.js';
import { parseDocument } from 'yaml';
import grammarSchema from '../schema/grammar.v1.json' with { type: 'json' };
import precompiledValidator from './generated/grammar-validator.ts';
import { parseTemplate } from './template.ts';
import type { GrammarDocument, GrammarIssue, StructureNode } from './types.ts';

export { grammarSchema };

export type GrammarFormat = 'yaml' | 'json';

/** Keyword reported when a structure node references a record missing from `records`. */
export const RECORD_EXISTS_KEYWORD = 'recordExists';
/** Keyword reported when `max` is less than `min` (structure nodes and field lengths). */
export const MAX_AT_LEAST_MIN_KEYWORD = 'maxAtLeastMin';
/** Keyword reported when the document nests objects and arrays deeper than MAX_NESTING_DEPTH. */
export const MAX_DEPTH_KEYWORD = 'maxDepth';
/** Keyword reported when a non-X12 grammar sets an X12-only syntax property (CR-028). */
export const X12_ONLY_KEYWORD = 'x12Only';
/** Keyword reported when a `template` grammar's template text does not parse (WP-706). */
export const TEMPLATE_KEYWORD = 'template';
/** Syntax properties only an `x12` grammar may set (CR-028). */
export const X12_ONLY_SYNTAX_KEYS = ['transactionSetId', 'x12Version'] as const;
/**
 * Deepest object or array nesting a grammar may use, the root being depth 0. Real grammars
 * stay well under 20; the cap keeps hostile input from overflowing the stack in Ajv or in the
 * recursive structure checks, so it fails with a stable issue instead of a RangeError.
 */
export const MAX_NESTING_DEPTH = 128;

interface SchemaValidator {
  (value: unknown): boolean;
  errors?: ErrorObject[] | null;
}

// Ajv standalone code generated from the schema by scripts/generate-validator.ts with the options
// and `uri` format in validator-options.ts: no `new Function` at run time, so the console's CSP
// needs no 'unsafe-eval' (Q-481).
const validateSchema = precompiledValidator as unknown as SchemaValidator;

const escapePointer = (token: string): string => token.replace(/~/g, '~0').replace(/\//g, '~1');

function toIssue(error: ErrorObject): GrammarIssue {
  let path = error.instancePath;
  const params = error.params as Record<string, unknown>;
  // Point at the offending key itself, not at its parent object.
  if (error.keyword === 'required' && typeof params.missingProperty === 'string') {
    path = `${path}/${escapePointer(params.missingProperty)}`;
  } else if (
    error.keyword === 'additionalProperties' &&
    typeof params.additionalProperty === 'string'
  ) {
    path = `${path}/${escapePointer(params.additionalProperty)}`;
  }
  return { path, message: error.message ?? 'is invalid', keyword: error.keyword };
}

function schemaIssues(errors: readonly ErrorObject[]): GrammarIssue[] {
  const seen = new Set<string>();
  const issues: GrammarIssue[] = [];
  for (const error of errors) {
    // `if` only reports that a `then`/`else` branch failed; the branch error says why.
    if (error.keyword === 'if') continue;
    const issue = toIssue(error);
    const key = `${issue.path}\u0000${issue.keyword}\u0000${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push(issue);
  }
  return issues;
}

function checkMinMax(
  min: number | undefined,
  max: number | undefined,
  path: string,
  issues: GrammarIssue[],
): void {
  if (max !== undefined && max < (min ?? 0)) {
    issues.push({
      path: `${path}/max`,
      message: 'must be greater than or equal to min',
      keyword: MAX_AT_LEAST_MIN_KEYWORD,
    });
  }
}

const isBase = (doc: GrammarDocument): boolean => doc.extends === undefined || doc.extends === null;

function checkStructure(
  nodes: readonly StructureNode[],
  base: string,
  doc: GrammarDocument,
  issues: GrammarIssue[],
): void {
  nodes.forEach((node, index) => {
    const path = `${base}/${index}`;
    // Structure min defaults to 0 and max to 1, so { min: 2 } alone is also invalid.
    checkMinMax(node.min, node.max ?? 1, path, issues);
    if (node.children !== undefined) {
      checkStructure(node.children, `${path}/children`, doc, issues);
    } else if (
      // SPEC-Q-018: section 9's own example omits most records; this Q-007 rule still applies.
      node.record !== undefined &&
      doc.records !== undefined &&
      !Object.hasOwn(doc.records, node.record) &&
      isBase(doc)
    ) {
      issues.push({
        path: `${path}/record`,
        message: `must name a record defined in records (missing "${node.record}")`,
        keyword: RECORD_EXISTS_KEYWORD,
      });
    }
  });
}

/**
 * Rules JSON Schema cannot express: max at least min, structure records defined (Q-007),
 * X12-only syntax properties on X12 grammars only (CR-028), and a template that parses (WP-706).
 */
function semanticIssues(doc: GrammarDocument): GrammarIssue[] {
  const issues: GrammarIssue[] = [];
  if (doc.editype !== 'x12') {
    for (const key of X12_ONLY_SYNTAX_KEYS) {
      if (doc.syntax?.[key] === undefined) continue;
      issues.push({
        path: `/syntax/${key}`,
        message: `${key} is allowed on x12 grammars only, not on ${doc.editype}`,
        keyword: X12_ONLY_KEYWORD,
      });
    }
  }
  if (doc.structure !== undefined) checkStructure(doc.structure, '/structure', doc, issues);
  const template = doc.editype === 'template' ? doc.syntax?.template : undefined;
  if (template !== undefined) {
    // Q-744 point 3, Q-790 point 3: the text must parse and fit in 65,536 UTF-8 bytes.
    const parsed = parseTemplate(template);
    if (!parsed.ok) {
      const { line, column, reason } = parsed.error;
      issues.push({
        path: '/syntax/template',
        message: `template does not parse at line ${line}, column ${column}: ${reason}`,
        keyword: TEMPLATE_KEYWORD,
        line,
        column,
      });
    }
  }
  for (const [id, record] of Object.entries(doc.records ?? {})) {
    (record.fields ?? []).forEach((field, i) => {
      const fieldPath = `/records/${escapePointer(id)}/fields/${i}`;
      checkMinMax(field.min, field.max, fieldPath, issues);
      (field.composite ?? []).forEach((sub, j) => {
        checkMinMax(sub.min, sub.max, `${fieldPath}/composite/${j}`, issues);
      });
    });
  }
  return issues;
}

function invalid(issues: GrammarIssue[]): SpurError {
  return new SpurError(
    'GRAMMAR_INVALID',
    `Grammar document is invalid: ${issues.length} issue${issues.length === 1 ? '' : 's'}`,
    { details: { issues } },
  );
}

/** Iterative, so it cannot overflow itself. Returns the first value nested too deep. */
function depthIssue(value: unknown): GrammarIssue | undefined {
  const stack: [unknown, string, number][] = [[value, '', 0]];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [node, path, depth] = entry;
    if (typeof node !== 'object' || node === null) continue;
    if (depth > MAX_NESTING_DEPTH) {
      return {
        path,
        message: `must not nest objects and arrays deeper than ${MAX_NESTING_DEPTH} levels`,
        keyword: MAX_DEPTH_KEYWORD,
      };
    }
    for (const [key, child] of Object.entries(node)) {
      stack.push([child, `${path}/${escapePointer(key)}`, depth + 1]);
    }
  }
  return undefined;
}

/**
 * Validates an already-parsed value against grammar.v1.json only. Returns it typed, or throws
 * SpurError GRAMMAR_INVALID with `details.issues`. Loaders use parseGrammar or validateGrammar.
 */
export function validateGrammarSchema(value: unknown): GrammarDocument {
  const tooDeep = depthIssue(value);
  if (tooDeep !== undefined) throw invalid([tooDeep]);
  if (!validateSchema(value)) throw invalid(schemaIssues(validateSchema.errors ?? []));
  return value as unknown as GrammarDocument;
}

/**
 * Validates an already-parsed value against grammar.v1.json and the rules the schema cannot
 * express. Returns it typed, or throws SpurError GRAMMAR_INVALID with `details.issues`.
 */
export function validateGrammar(value: unknown): GrammarDocument {
  const doc = validateGrammarSchema(value);
  const issues = semanticIssues(doc);
  if (issues.length > 0) throw invalid(issues);
  return doc;
}

function parseText(text: string, format: GrammarFormat): unknown {
  if (format === 'json') {
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw new SpurError('GRAMMAR_INVALID', 'Grammar document is not valid JSON', {
        cause,
        details: { issues: [{ path: '', message: String(cause), keyword: 'json' }] },
      });
    }
  }
  let doc: ReturnType<typeof parseDocument>;
  let value: unknown;
  try {
    doc = parseDocument(text, { uniqueKeys: true, prettyErrors: true });
    // toJS throws on alias exhaustion ("billion laughs"); a RangeError is possible on
    // pathological nesting. Both are input faults, so they become GRAMMAR_INVALID.
    value = doc.errors.length > 0 ? undefined : doc.toJS({ maxAliasCount: 100 });
  } catch (cause) {
    throw new SpurError('GRAMMAR_INVALID', 'Grammar document is not valid YAML', {
      cause,
      details: { issues: [{ path: '', message: String(cause), keyword: 'yaml' }] },
    });
  }
  if (doc.errors.length > 0) {
    const issues: GrammarIssue[] = doc.errors.map((e) => ({
      path: '',
      message: e.message,
      keyword: 'yaml',
    }));
    throw new SpurError('GRAMMAR_INVALID', 'Grammar document is not valid YAML', {
      details: { issues },
    });
  }
  return value;
}

/**
 * Parses a grammar document from YAML or JSON text and validates it (REQ-GRM-001).
 * Throws SpurError GRAMMAR_INVALID whose `details.issues` lists `{ path, message, keyword }`,
 * `path` being a JSON Pointer into the document. Checks run in stages: syntax, nesting depth
 * (MAX_NESTING_DEPTH), the JSON Schema, then the rules the schema cannot express
 * (`maxAtLeastMin`, `recordExists`, `x12Only`, `template`). A stage runs only if the earlier ones passed, so a
 * document with both schema and semantic faults reports only the schema issues.
 */
export function parseGrammar(text: string, format: GrammarFormat): GrammarDocument {
  return validateGrammar(parseText(text, format));
}
