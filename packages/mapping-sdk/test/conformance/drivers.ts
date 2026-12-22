import { defineMapping, type RunInput, runMapping, type SdkHost } from '../../src/runtime/index.ts';
import { CASE_CONTEXT, type CaseResult, type ConformanceCase } from './cases.ts';

// The Node driver and the pieces both drivers share. The sandbox driver belongs in
// packages/script-runtime/test/conformance (WP-203 part 2), which can open a WP-202 session; this
// package cannot depend on script-runtime without a cycle.

/** `maxOutputDocuments` and `maxChainDepth` as the REQ-SCR-003 defaults. */
export const CASE_LIMITS = { maxOutputDocuments: 10_000, maxChainDepth: 5 };

/** The `run` input a case gives the runtime, the way the WP-202 host builds it. */
export function caseInput(c: ConformanceCase): RunInput {
  return {
    document: c.document as RunInput['document'],
    context: JSON.parse(JSON.stringify(CASE_CONTEXT)),
    chainDepth: 0,
    limits: CASE_LIMITS,
    kind: 'mapping',
  };
}

/**
 * The case's mapping as a compiled script under the bundle ABI (packages/script-runtime README):
 * a classic script declaring `__spurMapping` and reading the SDK from `__spurSdk`.
 */
export function caseBundleSource(c: ConformanceCase): string {
  const { from, to, map } = c.mapping;
  return `var __spurMapping = { default: __spurSdk.defineMapping({ from: ${JSON.stringify(from)}, to: ${JSON.stringify(to)}, ${map.toString()} }) };\n`;
}

/** A bridge stand-in: the cases use none of the host services except `chain`, which is allowed. */
const host: SdkHost = {
  chain() {},
  lookup: () => null,
  reverse: () => null,
  now: () => '2026-12-22T10:30:00.000Z',
  log() {},
  counterNext: () => '1',
  stateGet: () => null,
  stateSet() {},
  stateDelete() {},
};

const empty = { outputs: [], emitted: [], chained: [] };

/**
 * Runs a case on the runtime in Node. An uncaught error becomes the outcome the WP-202 host gives
 * it (`FIELD_MISSING` or `MAPPING_LIMIT` when the SDK set that code, else `MAPPING_ERROR`, with
 * `name: message`), and an error drops every document, as the host does.
 */
export function runNode(c: ConformanceCase): CaseResult {
  let json: string;
  try {
    json = runMapping(defineMapping(c.mapping), JSON.stringify(caseInput(c)), host);
  } catch (error) {
    const e = error as { name?: unknown; code?: unknown; message?: unknown };
    const code =
      e.code === 'FIELD_MISSING' || e.code === 'MAPPING_LIMIT' ? e.code : 'MAPPING_ERROR';
    return {
      outcome: { kind: 'error', code, message: `${String(e.name)}: ${String(e.message)}` },
      ...empty,
    };
  }
  const result = JSON.parse(json) as CaseResult;
  return result.outcome.kind === 'fail' ? { outcome: result.outcome, ...empty } : result;
}

/** The serialized form both drivers must agree on byte for byte (AC1). */
export const serialize = (result: CaseResult): string => JSON.stringify(result);
