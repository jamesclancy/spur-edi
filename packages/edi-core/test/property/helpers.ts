// Shared set-up for the WP-112 property suites (section 17 Property): the sample grammars, the
// code list fixture, the WP-110 validator, and fast-check parameters from the environment.
import { type EffectiveGrammar, grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import type * as fc from 'fast-check';
import {
  type GeneratedNode,
  SAMPLE_CODE_LISTS,
  sampleCodeListSources,
} from '../../../test-fixtures/src/arbitraries/index.ts';
import {
  codeListLookup,
  createCodecRegistry,
  createFieldValidator,
  type FieldValidator,
  ISSUE_KINDS,
  type Issue,
  type Node,
} from '../../src/index.ts';

/** Default cases per grammar on every PR (section 17 Property). */
export const DEFAULT_PROPERTY_RUNS = 1000;

/**
 * Cases per property: `SPUR_PROPERTY_RUNS` (the nightly workflow sets 100,000), else 1,000.
 * `SPUR_PROPERTY_SEED` and `SPUR_PROPERTY_PATH` replay a failure that fast-check reported.
 */
export function propertyParams<T = unknown>(
  env: Readonly<Record<string, string | undefined>> = process.env,
): fc.Parameters<T> & { numRuns: number } {
  const runs = Number.parseInt(env.SPUR_PROPERTY_RUNS ?? '', 10);
  const seed = Number.parseInt(env.SPUR_PROPERTY_SEED ?? '', 10);
  return {
    numRuns: Number.isSafeInteger(runs) && runs > 0 ? runs : DEFAULT_PROPERTY_RUNS,
    ...(Number.isSafeInteger(seed) ? { seed } : {}),
    ...(env.SPUR_PROPERTY_PATH ? { path: env.SPUR_PROPERTY_PATH } : {}),
  };
}

/** Vitest timeout for a property: generous, and scaled with the run count for nightly runs. */
export function propertyTimeout(runs = propertyParams().numRuns): number {
  return Math.max(120_000, runs * 120);
}

// Read through Vite's import.meta.glob, so the tests need no Node I/O (REQ-CON-002).
const SAMPLES = import.meta.glob('../../../grammar-packs/samples/*/*.sample.{yaml,json}', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const compiled = new Map<string, EffectiveGrammar>();

/** The sample grammar of `editype` (WP-006), loaded and compiled once. */
export function sampleGrammar(editype: string): EffectiveGrammar {
  let grammar = compiled.get(editype);
  if (grammar === undefined) {
    grammar = loadSample(editype);
    compiled.set(editype, grammar);
  }
  return grammar;
}

function loadSample(editype: string): EffectiveGrammar {
  const files: Record<string, [string, 'yaml' | 'json']> = {
    csv: ['csv/acme_order_v1.sample.yaml', 'yaml'],
    edifact: ['edifact/ORDERS_D96A.sample.yaml', 'yaml'],
    fixed: ['fixed/acme_order_v1.sample.yaml', 'yaml'],
    json: ['json/acme_order_v1.sample.json', 'json'],
    x12: ['x12/ZZ_DEMO_ORDER.sample.yaml', 'yaml'],
    xml: ['xml/acme_order_v1.sample.yaml', 'yaml'],
  };
  const [file, format] = files[editype] as [string, 'yaml' | 'json'];
  const doc = parseGrammar(SAMPLES[`../../../grammar-packs/samples/${file}`] ?? '', format);
  return loadGrammar(`${doc.editype}/${doc.messageType}@1`, grammarSource([doc])).compiled;
}

export const registry = createCodecRegistry();
export const codeLists = SAMPLE_CODE_LISTS;
const fieldValidator = createFieldValidator({
  codeLists: codeListLookup(sampleCodeListSources()),
});

// SPEC-Q-216: the X12 sample grammar declares ISA02/ISA04 as required, ISA06/ISA08 with 15
// characters and ISA10/GS05 with format HHMM (hour, month), while the X12 codec reads the
// fixed-width ISA values trimmed (blank ones absent). Until Q-216 is answered, field issues on the
// ISA and GS envelope segments are left out; every other record is validated.
const X12_ENVELOPE_FIELD_EXEMPT = new Set(['ISA', 'GS']);

/** The WP-110 validator with the sample code list fixture (and the Q-216 exemption). */
export const validateFields: FieldValidator = (tree, grammar, context) =>
  fieldValidator(tree, grammar, context).filter(
    (issue) =>
      !(
        grammar.grammar.editype === 'x12' &&
        X12_ENVELOPE_FIELD_EXEMPT.has(issue.recordId ?? '') &&
        issue.kind?.startsWith('field.')
      ),
  );
export const options = { registry, validateFields };

/** Generated trees are plain section 9 trees. */
export const asNode = (tree: GeneratedNode): Node => tree;

/**
 * REQ-GRM-004 under WP-110's rules: every issue has a code, severity and message, and says where
 * it is. A catalogue issue carries record id and node path, plus the field address when it is
 * about a field; a codec issue without a record (`PARSE_SYNTAX`) carries a segment or byte offset.
 * Returns the names of the fields missing.
 */
export function missingIssueFields(issue: Issue): string[] {
  const missing: string[] = (['code', 'severity', 'message'] as const).filter((key) => !issue[key]);
  if (issue.kind !== undefined) {
    if (issue.recordId === undefined) missing.push('recordId');
    if (issue.nodePath === undefined) missing.push('nodePath');
    if (ISSUE_KINDS[issue.kind].subject === 'field' && issue.field === undefined) {
      missing.push('field');
    }
  } else if (
    issue.recordId === undefined &&
    issue.nodePath === undefined &&
    issue.segment === undefined &&
    issue.offset === undefined
  ) {
    missing.push('location');
  }
  return missing;
}

export const errors = (issues: readonly Issue[]): Issue[] =>
  issues.filter((issue) => issue.severity === 'error');
