// The graph types, the printer and the edit operations. They load without the TypeScript compiler;
// the parser is the separate entry `@spur/mapping-graph/parse`, which apps/web runs in a lazily
// loaded worker (Q-970).
export {
  addLoop,
  addVariable,
  addWrite,
  canMoveStep,
  canRemoveStep,
  type EditFailure,
  type EditResult,
  type FieldAddress,
  isEditFailure,
  type ListedStep,
  listSteps,
  moveStep,
  readField,
  removeStep,
  type StepPath,
  stepAt,
  stepsIn,
  subExprs,
} from './edit.ts';
export {
  type BinaryOp,
  type Expr,
  isParseFailure,
  type Level,
  type MappingGraph,
  type MessageRef,
  type ParseFailure,
  READ_METHODS,
  type Span,
  type Step,
  WRITE_METHODS,
} from './model.ts';
export { printMapping, printStep } from './print.ts';
