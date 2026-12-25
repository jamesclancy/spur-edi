// Node entry of the SDK runtime (`@spur/mapping-sdk/runtime`): the same code the sandbox prelude
// bundles, for the conformance suite and the test bench (REQ-SCR-005).
export { Decimal } from '@spur/edi-core';
export { defineHook, defineMapping } from './define.ts';
export { createDoc, type DocState, docState } from './doc.ts';
export { applyWrites, compileFields, type FieldWrite } from './fields.ts';
export {
  type FieldRead,
  MAX_READ_FIELD,
  MAX_READ_PATH,
  MAX_TRACKED_READS,
  ReadTracker,
  type TrackedReads,
} from './reads.ts';
export {
  type HookReturn,
  type RunInput,
  type RunOutcome,
  type RunResult,
  runMapping,
  runScript,
  type SdkHost,
} from './run.ts';
export { fieldText, parseDecimalText } from './values.ts';
