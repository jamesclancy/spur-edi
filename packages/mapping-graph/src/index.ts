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
  type MoveTargets,
  moveStep,
  moveTargets,
  readField,
  removeStep,
  type StepPath,
  stepAt,
  stepsIn,
  subExprs,
} from './edit.ts';
export {
  type BinaryOp,
  type BlockLayout,
  type Expr,
  isParseFailure,
  type Level,
  type MappingGraph,
  type MappingLayout,
  type MessageRef,
  type ParseFailure,
  READ_METHODS,
  type Span,
  type Step,
  type StepLayout,
  WRITE_METHODS,
} from './model.ts';
export {
  type ActionSpec,
  addAction,
  addBinding,
  addGuard,
  buildValue,
  CONTEXT_VALUES,
  type Condition,
  type ContextValue,
  type FunctionSpec,
  type GuardStop,
  templateRaw,
  type ValueSpec,
} from './nodes.ts';
export { MOVES_OFF, movesOff, type OrderUse, orderLabel, orderUses } from './order.ts';
export { type PrintOptions, printMapping, printStep } from './print.ts';
