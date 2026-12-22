import type { ScriptBundle, ScriptInput, ScriptResult, ScriptSession } from '@spur/ports';
import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost } from '@spur/ports/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CASE_CONTEXT,
  CASES,
  type CaseResult,
  type ConformanceCase,
} from '../../../mapping-sdk/test/conformance/cases.ts';
import {
  CASE_LIMITS,
  caseBundleSource,
  runNode,
  serialize,
} from '../../../mapping-sdk/test/conformance/drivers.ts';
import { createQuickJsRuntime, SDK_VERSION } from '../../src/index.ts';

// WP-203 SDK conformance suite, sandbox driver: every case of the table in
// packages/mapping-sdk/test/conformance runs in a WP-202 session with the real prelude, and its
// serialized result must equal the Node driver's byte for byte (AC1) and across sessions (AC12).

function bundleOf(c: ConformanceCase): ScriptBundle {
  return {
    kind: 'mapping',
    mappingVersionId: '0190a000-0000-7000-8000-0000000000c1',
    compiledJs: caseBundleSource(c),
    sourceMap: '',
    sdkVersion: SDK_VERSION,
    sourceHash: '0'.repeat(64),
  };
}

function inputOf(c: ConformanceCase): ScriptInput {
  return {
    artifactId: '0190a000-0000-7000-8000-0000000000c2',
    document: c.document as ScriptInput['document'],
    context: structuredClone(CASE_CONTEXT),
    chainDepth: 0,
    randomSeed: 'conformance',
  };
}

/** The `ScriptResult` members the SDK decides, as the Node driver returns them. */
function caseResult(result: ScriptResult): CaseResult {
  const { outcome } = result;
  const out: CaseResult = {
    outcome:
      outcome.kind === 'error'
        ? { kind: 'error', code: outcome.code, message: outcome.message }
        : outcome,
    outputs: result.outputs as CaseResult['outputs'],
    emitted: result.emitted as CaseResult['emitted'],
    chained: result.chained as CaseResult['chained'],
  };
  if (result.businessRef !== undefined) out.businessRef = result.businessRef;
  return out;
}

describe('WP-203 SDK conformance (sandbox driver)', () => {
  const sessions: ScriptSession[] = [];
  beforeAll(async () => {
    expect(DEFAULT_SCRIPT_LIMITS).toMatchObject(CASE_LIMITS);
    const runtime = createQuickJsRuntime();
    sessions.push(await runtime.open(DEFAULT_SCRIPT_LIMITS));
    sessions.push(await runtime.open(DEFAULT_SCRIPT_LIMITS));
  });
  afterAll(async () => {
    await Promise.all(sessions.map((s) => s.close()));
  });

  it.each(CASES.map((c) => [c.name, c] as const))('AC1 AC12 %s', async (_name, c) => {
    const node = serialize(runNode(c));
    const [first, second] = await Promise.all(
      sessions.map(async (s) =>
        serialize(caseResult(await s.run(bundleOf(c), inputOf(c), fakeScriptHost()))),
      ),
    );
    expect(first).toBe(node);
    expect(second).toBe(first);
    expect(JSON.parse(first ?? '')).toEqual(c.expected);
  });
});
