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
  SchemaMetaFieldDef,
  type SelectionSetNode,
  TypeMetaFieldDef,
  TypeNameMetaFieldDef,
  type ValidationContext,
  type ValidationRule,
  type ValueNode,
} from 'graphql';

// REQ-API-007, Q-069 point 3, Q-075 point 3 as amended by Q-193: an in-house depth and cost rule, checked during
// validation, so a breach never reaches a resolver.

export const DEFAULT_MAX_DEPTH = 10;
export const DEFAULT_MAX_COST = 10_000;
/** Multiplier of a connection without `first` (Q-011 default page). */
export const DEFAULT_LIST_SIZE = 50;
/** Multiplier of a plain list field such as `Partner.groups` (Q-193). */
export const PLAIN_LIST_SIZE = 10;
/** The largest page a connection returns (Q-011); a `first` above it is counted as this. */
export const MAX_LIST_SIZE = 200;

/** Depth and cost budget of `__schema` and `__type` selections when they have their own. */
export interface IntrospectionLimits {
  maxDepth: number;
  maxCost: number;
}

export interface OperationLimits {
  maxDepth: number;
  maxCost: number;
  /**
   * A separate, bounded budget for `__schema` and `__type` selections (development, so GraphiQL
   * loads). Without it they count against `maxDepth` and `maxCost` like any other field.
   */
  introspection?: IntrospectionLimits;
}

export interface OperationMeasure {
  depth: number;
  cost: number;
  /** Depth and cost of `__schema` and `__type` selections when they have their own budget. */
  introspectionDepth: number;
  introspectionCost: number;
}

/**
 * The introspection allowance in development: depth 15 and cost 75,000 under the same cost model.
 * The standard GraphiQL introspection query (`getIntrospectionQuery` with every option) is 15
 * levels deep and costs about 52,000, because its type, field and argument lists each count as 10
 * (Q-193). The cost depends only on the query's shape, not on the size of the schema. Two copies
 * of it (about 99,000), or a `types { fields { type { fields ...` chain, do not fit.
 */
export const DEFAULT_INTROSPECTION_LIMITS: IntrospectionLimits = {
  maxDepth: 15,
  maxCost: 75_000,
};

const ZERO: OperationMeasure = { depth: 0, cost: 0, introspectionDepth: 0, introspectionCost: 0 };

const isSchemaIntrospection = (name: string) => name === '__schema' || name === '__type';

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
    // A page of 0 still resolves `pageInfo` and `totalCount`, so it counts as at least 1.
    return Math.min(Math.max(Number(value.value), 1), MAX_LIST_SIZE);
  }
  // A connection's own edges and nodes lists are already counted by its `first`.
  if (isListType(getNullableType(type)) && !isConnectionType(parent)) return PLAIN_LIST_SIZE;
  return 1;
}

/**
 * Depth and cost of one operation. Every field costs 1; a list or connection field multiplies
 * the cost of its subtree by `first` (default 50), or by 10 for a plain list (Q-193). Depth counts field
 * levels: `{ a { b } }` is 2. Introspection fields count like any other field, aliases included;
 * with `limits.introspection`, `__schema` and `__type` selections are measured into their own
 * `introspectionDepth` and `introspectionCost` instead.
 *
 * Each fragment is measured once and memoised by name: its type condition is fixed, so its
 * measure does not depend on where it is spread. A fragment cycle counts as empty (it is
 * reported by NoFragmentCyclesRule). Given `limits`, the walk stops as soon as any measure passes
 * its limit, so the result is then a lower bound that is already over the limit.
 */
export function measureOperation(
  context: Pick<ValidationContext, 'getSchema' | 'getFragment'>,
  operation: OperationDefinitionNode,
  limits?: Partial<OperationLimits>,
): OperationMeasure {
  const schema = context.getSchema();
  const root =
    operation.operation === 'query'
      ? schema.getQueryType()
      : operation.operation === 'mutation'
        ? schema.getMutationType()
        : schema.getSubscriptionType();
  if (!root) return ZERO;
  const variableDefaults = new Map(
    (operation.variableDefinitions ?? []).map((d) => [d.variable.name.value, d.defaultValue]),
  );
  const maxDepth = limits?.maxDepth ?? Number.POSITIVE_INFINITY;
  const maxCost = limits?.maxCost ?? Number.POSITIVE_INFINITY;
  const allowance = limits?.introspection;
  // Under `__schema` or `__type` (an introspection parent type, `__Type` and the like) the
  // ordinary measure of a subtree becomes introspection measure one level up, so with an
  // allowance it is held to the allowance there. Stopping on the ordinary limits instead would
  // memoise a truncated fragment and undercount the allowance.
  const over = (m: OperationMeasure, parent: GraphQLNamedType) => {
    if (allowance !== undefined && parent.name.startsWith('__')) {
      return m.depth > allowance.maxDepth || m.cost > allowance.maxCost;
    }
    return (
      m.depth > maxDepth ||
      m.cost > maxCost ||
      (allowance !== undefined &&
        (m.introspectionDepth > allowance.maxDepth || m.introspectionCost > allowance.maxCost))
    );
  };

  const fragments = new Map<string, OperationMeasure>();
  const inProgress = new Set<string>();

  const walk = (set: SelectionSetNode, parent: GraphQLNamedType): OperationMeasure => {
    const total = { ...ZERO };
    const add = (m: OperationMeasure) => {
      total.depth = Math.max(total.depth, m.depth);
      total.cost += m.cost;
      total.introspectionDepth = Math.max(total.introspectionDepth, m.introspectionDepth);
      total.introspectionCost += m.introspectionCost;
    };
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        const name = sel.name.value;
        // Introspection meta-fields are not in `getFields()`; take them from the schema.
        const field: GraphQLField<unknown, unknown> | undefined =
          name === '__typename'
            ? TypeNameMetaFieldDef
            : name === '__schema'
              ? SchemaMetaFieldDef
              : name === '__type'
                ? TypeMetaFieldDef
                : isObjectType(parent) || isInterfaceType(parent)
                  ? parent.getFields()[name]
                  : undefined;
        // Unknown fields are reported by the standard rules.
        if (!field) continue;
        const child = sel.selectionSet ? walk(sel.selectionSet, getNamedType(field.type)) : ZERO;
        const factor = multiplierOf(sel, field.type, parent, variableDefaults);
        const depth = child.depth + 1;
        const cost = 1 + factor * child.cost;
        if (allowance !== undefined && isSchemaIntrospection(name)) {
          add({ ...ZERO, introspectionDepth: depth, introspectionCost: cost });
        } else {
          add({
            depth,
            cost,
            introspectionDepth: child.introspectionDepth,
            introspectionCost: factor * child.introspectionCost,
          });
        }
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const typeName = sel.typeCondition?.name.value;
        const type = (typeName && schema.getType(typeName)) || parent;
        add(walk(sel.selectionSet, type));
      } else {
        add(measureFragment(sel.name.value, parent));
      }
      if (over(total, parent)) break;
    }
    return total;
  };

  const measureFragment = (name: string, parent: GraphQLNamedType): OperationMeasure => {
    const known = fragments.get(name);
    if (known) return known;
    // A fragment cycle is reported by NoFragmentCyclesRule; stop walking it here.
    if (inProgress.has(name)) return ZERO;
    const fragment: FragmentDefinitionNode | null | undefined = context.getFragment(name);
    if (!fragment) return ZERO;
    inProgress.add(name);
    const type = schema.getType(fragment.typeCondition.name.value) ?? parent;
    const measure = walk(fragment.selectionSet, type);
    inProgress.delete(name);
    fragments.set(name, measure);
    return measure;
  };

  return walk(operation.selectionSet, root);
}

/** The validation rule the API server installs; one error per operation over a limit. */
export function createLimitsRule(limits: Partial<OperationLimits> = {}): ValidationRule {
  const maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxCost = limits.maxCost ?? DEFAULT_MAX_COST;
  const allowance = limits.introspection;
  const resolved: OperationLimits = {
    maxDepth,
    maxCost,
    ...(allowance ? { introspection: allowance } : {}),
  };
  return (context) => ({
    OperationDefinition(operation) {
      const measured = measureOperation(context, operation, resolved);
      const { depth, cost } = measured;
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
      } else if (allowance && measured.introspectionDepth > allowance.maxDepth) {
        context.reportError(
          new GraphQLError(
            `Introspection depth ${measured.introspectionDepth} exceeds the limit of ${allowance.maxDepth}`,
            { nodes: [operation], extensions: { code: 'BAD_USER_INPUT' } },
          ),
        );
      } else if (allowance && measured.introspectionCost > allowance.maxCost) {
        context.reportError(
          new GraphQLError(
            `Introspection cost ${measured.introspectionCost} exceeds the limit of ${allowance.maxCost}`,
            { nodes: [operation], extensions: { code: 'BAD_USER_INPUT' } },
          ),
        );
      }
    },
  });
}
