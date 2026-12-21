import {
  execute,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  parse,
  type GraphQLSchema as Schema,
  specifiedRules,
  validate,
} from 'graphql';
import { describe, expect, it, vi } from 'vitest';
import {
  createLimitsRule,
  DEFAULT_MAX_COST,
  DEFAULT_MAX_DEPTH,
  measureOperation,
} from '../src/limits.ts';
import { schema } from '../src/schema/index.ts';

// A small schema with a spy on every resolver: `node` nests without end, `nodes` is a plain
// list and `page(first)` a connection, as the real schema's shapes are.
const spy = vi.fn((parent: unknown) => parent ?? {});
const Node: GraphQLObjectType = new GraphQLObjectType({
  name: 'Node',
  fields: () => ({
    id: { type: GraphQLInt, resolve: () => 1 },
    node: { type: Node, resolve: spy },
    nodes: { type: new GraphQLList(new GraphQLNonNull(Node)), resolve: () => [{}] },
    page: {
      type: NodeConnection,
      args: { first: { type: GraphQLInt } },
      resolve: () => ({ edges: [] }),
    },
  }),
});
const NodeEdge = new GraphQLObjectType({ name: 'NodeEdge', fields: { node: { type: Node } } });
const NodeConnection: GraphQLObjectType = new GraphQLObjectType({
  name: 'NodeConnection',
  fields: { edges: { type: new GraphQLList(NodeEdge) } },
});
const spySchema = new GraphQLSchema({
  query: new GraphQLObjectType({ name: 'Query', fields: { node: { type: Node, resolve: spy } } }),
});

/** Validates with the limits rule and executes only when valid, as the API server does. */
async function runLimited(source: string, s: Schema = spySchema, maxCost = DEFAULT_MAX_COST) {
  const document = parse(source);
  const errors = validate(s, document, [...specifiedRules, createLimitsRule({ maxCost })]);
  if (errors.length > 0) return { errors, data: undefined };
  return execute({ schema: s, document });
}

const nested = (levels: number) =>
  `{ ${'node { '.repeat(levels - 1)}id${' }'.repeat(levels - 1)} }`;

const measure = (source: string, s: Schema = schema) => {
  const document = parse(source);
  const operation = document.definitions[0];
  if (operation?.kind !== 'OperationDefinition') throw new Error('no operation');
  const fragments = new Map(
    document.definitions.flatMap((d) =>
      d.kind === 'FragmentDefinition' ? [[d.name.value, d]] : [],
    ),
  );
  return measureOperation(
    { getSchema: () => s, getFragment: (name) => fragments.get(name) ?? null },
    operation,
  );
};

describe('AC6 REQ-API-007 depth and cost limits', () => {
  it('REQ-API-007 depth counts field levels', () => {
    expect(measure(nested(11), spySchema).depth).toBe(11);
    expect(measure('{ partners { edges { node { id } } } }').depth).toBe(4);
  });

  it('REQ-API-007 a query nested 10 levels runs', async () => {
    spy.mockClear();
    const result = await runLimited(nested(DEFAULT_MAX_DEPTH));
    expect(result.errors).toBeUndefined();
    expect(spy).toHaveBeenCalled();
  });

  it('REQ-API-007 a query nested 11 levels is rejected before execution', async () => {
    spy.mockClear();
    const result = await runLimited(nested(11));
    expect(result.errors?.map((e) => e.message)).toEqual([
      'Query depth 11 exceeds the limit of 10',
    ]);
    expect(result.errors?.[0]?.extensions).toMatchObject({ depth: 11, maxDepth: 10 });
    expect(spy).not.toHaveBeenCalled();
  });

  it('REQ-API-007 depth follows fragment spreads', async () => {
    spy.mockClear();
    const query = `{ node { node { ...Deep } } }
      fragment Deep on Node { ${'node { '.repeat(8)}id${' }'.repeat(8)} }`;
    const result = await runLimited(query);
    expect(result.errors?.[0]?.message).toMatch(/depth 11/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('REQ-API-007 each field costs 1; plain lists multiply their subtree by 50', () => {
    expect(measure('{ node { id } }', spySchema).cost).toBe(2);
    // node 1 + nodes (1 + 50 * (id 1))
    expect(measure('{ node { nodes { id } } }', spySchema).cost).toBe(1 + 1 + 50);
  });

  it('REQ-API-007 a connection multiplies by first, default 50, and its edges are not counted twice', () => {
    // node 1 + page (1 + 10 * (edges 1 + node 1 + id 1))
    expect(measure('{ node { page(first: 10) { edges { node { id } } } } }', spySchema).cost).toBe(
      1 + 1 + 10 * 3,
    );
    expect(measure('{ node { page { edges { node { id } } } } }', spySchema).cost).toBe(
      1 + 1 + 50 * 3,
    );
  });

  it('SPEC-Q-179 a variable first counts as its default, or as the page maximum of 200', () => {
    const q = (def: string) =>
      `query ($n: Int${def}) { node { page(first: $n) { edges { node { id } } } } }`;
    expect(measure(q(' = 5'), spySchema).cost).toBe(2 + 5 * 3);
    expect(measure(q(''), spySchema).cost).toBe(2 + 200 * 3);
  });

  it('REQ-API-007 a query whose cost exceeds the limit is rejected before execution', async () => {
    spy.mockClear();
    // 1 + 1 + 50 * (1 + 50 * (1 + 50)) = 127_552
    const result = await runLimited('{ node { nodes { nodes { nodes { id } } } } }');
    expect(result.errors?.map((e) => e.message)).toEqual([
      'Query cost 127552 exceeds the limit of 10000',
    ]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('REQ-API-007 the cost limit is configurable', async () => {
    spy.mockClear();
    const result = await runLimited('{ node { nodes { id } } }', spySchema, 51);
    expect(result.errors?.[0]?.message).toBe('Query cost 52 exceeds the limit of 51');
    expect(spy).not.toHaveBeenCalled();
  });

  it('REQ-API-007 introspection is not counted, so GraphiQL loads', () => {
    const ofType = `${'ofType { '.repeat(7)}name${' }'.repeat(7)}`;
    const introspection = `{ __schema { types { fields { type { ${ofType} } } } } }`;
    expect(measure(introspection)).toEqual({ depth: 0, cost: 0 });
  });

  it('REQ-API-007 the real schema: a partner page with groups is within both limits', () => {
    const { depth, cost } = measure(
      '{ partners(first: 20) { edges { node { id groups { id } } } } }',
    );
    expect(depth).toBeLessThanOrEqual(DEFAULT_MAX_DEPTH);
    expect(cost).toBeLessThanOrEqual(DEFAULT_MAX_COST);
  });
});
