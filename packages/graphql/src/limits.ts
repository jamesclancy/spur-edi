import {
  type FieldNode,
  type FragmentDefinitionNode,
  GraphQLError,
  type GraphQLField,
  type GraphQLNamedType,
  type GraphQLOutputType,
  getNamedType,
  getNullableType,
  isInterfaceType,
  isListType,
  isObjectType,
  Kind,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type ValidationContext,
  type ValidationRule,
  type ValueNode,
} from 'graphql';

// REQ-API-007, Q-069 point 3, Q-075 point 3: an in-house depth and cost rule, checked during
// validation, so a breach never reaches a resolver.

export const DEFAULT_MAX_DEPTH = 10;
export const DEFAULT_MAX_COST = 10_000;
/** Multiplier of a plain list, and of a connection without `first`. */
export const DEFAULT_LIST_SIZE = 50;
/** The largest page a connection returns (Q-011); a `first` above it is counted as this. */
export const MAX_LIST_SIZE = 200;

export interface OperationLimits {
  maxDepth: number;
  maxCost: number;
}

export interface OperationMeasure {
  depth: number;
  cost: number;
}

const isConnectionType = (type: GraphQLNamedType) => type.name.endsWith('Connection');

/**
 * The multiplier of a list or connection field. A literal `first` counts as given (clamped to
 * the page maximum). SPEC-Q-179: a `first` from a variable counts as the variable's literal
 * default, or the page maximum when it has none, because validation runs without variables.
 */
function multiplierOf(
  node: FieldNode,
  type: GraphQLOutputType,
  parent: GraphQLNamedType,
  variableDefaults: ReadonlyMap<string, ValueNode | undefined>,
): number {
  const named = getNamedType(type);
  if (isConnectionType(named)) {
    const first = node.arguments?.find((a) => a.name.value === 'first')?.value;
    let value: ValueNode | undefined = first;
    if (value?.kind === Kind.VARIABLE) {
      value = variableDefaults.get(value.name.value);
      if (value === undefined) return MAX_LIST_SIZE;
    }
    if (value === undefined || value.kind === Kind.NULL) return DEFAULT_LIST_SIZE;
    if (value.kind !== Kind.INT) return MAX_LIST_SIZE;
    return Math.min(Math.max(Number(value.value), 0), MAX_LIST_SIZE);
  }
  // A connection's own edges and nodes lists are already counted by its `first`.
  if (isListType(getNullableType(type)) && !isConnectionType(parent)) return DEFAULT_LIST_SIZE;
  return 1;
}

/**
 * Depth and cost of one operation. Every field costs 1; a list or connection field multiplies
 * the cost of its subtree by `first` (default 50), or by 50 for a plain list. Depth counts field
 * levels: `{ a { b } }` is 2. Introspection fields (`__schema`, `__type`, `__typename`) are
 * free and not counted, so GraphiQL works in development; production accepts only persisted
 * documents (REQ-API-006).
 */
export function measureOperation(
  context: Pick<ValidationContext, 'getSchema' | 'getFragment'>,
  operation: OperationDefinitionNode,
): OperationMeasure {
  const schema = context.getSchema();
  const root =
    operation.operation === 'query'
      ? schema.getQueryType()
      : operation.operation === 'mutation'
        ? schema.getMutationType()
        : schema.getSubscriptionType();
  if (!root) return { depth: 0, cost: 0 };
  const variableDefaults = new Map(
    (operation.variableDefinitions ?? []).map((d) => [d.variable.name.value, d.defaultValue]),
  );

  const walk = (
    set: SelectionSetNode,
    parent: GraphQLNamedType,
    visiting: ReadonlySet<string>,
  ): OperationMeasure => {
    let depth = 0;
    let cost = 0;
    const add = (m: OperationMeasure) => {
      depth = Math.max(depth, m.depth);
      cost += m.cost;
    };
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        if (sel.name.value.startsWith('__')) continue;
        const field: GraphQLField<unknown, unknown> | undefined =
          isObjectType(parent) || isInterfaceType(parent)
            ? parent.getFields()[sel.name.value]
            : undefined;
        // Unknown fields are reported by the standard rules.
        if (!field) continue;
        const child = sel.selectionSet
          ? walk(sel.selectionSet, getNamedType(field.type), visiting)
          : { depth: 0, cost: 0 };
        const factor = multiplierOf(sel, field.type, parent, variableDefaults);
        add({ depth: child.depth + 1, cost: 1 + factor * child.cost });
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const typeName = sel.typeCondition?.name.value;
        const type = (typeName && schema.getType(typeName)) || parent;
        add(walk(sel.selectionSet, type, visiting));
      } else {
        const name = sel.name.value;
        // A fragment cycle is reported by NoFragmentCyclesRule; stop walking it here.
        if (visiting.has(name)) continue;
        const fragment: FragmentDefinitionNode | null | undefined = context.getFragment(name);
        if (!fragment) continue;
        const type = schema.getType(fragment.typeCondition.name.value) ?? parent;
        add(walk(fragment.selectionSet, type, new Set([...visiting, name])));
      }
    }
    return { depth, cost };
  };
  return walk(operation.selectionSet, root, new Set());
}

/** The validation rule the API server installs; one error per operation over a limit. */
export function createLimitsRule(limits: Partial<OperationLimits> = {}): ValidationRule {
  const maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxCost = limits.maxCost ?? DEFAULT_MAX_COST;
  return (context) => ({
    OperationDefinition(operation) {
      const { depth, cost } = measureOperation(context, operation);
      const extensions = { code: 'BAD_USER_INPUT', depth, cost, maxDepth, maxCost };
      if (depth > maxDepth) {
        context.reportError(
          new GraphQLError(`Query depth ${depth} exceeds the limit of ${maxDepth}`, {
            nodes: [operation],
            extensions,
          }),
        );
      } else if (cost > maxCost) {
        context.reportError(
          new GraphQLError(`Query cost ${cost} exceeds the limit of ${maxCost}`, {
            nodes: [operation],
            extensions,
          }),
        );
      }
    },
  });
}
