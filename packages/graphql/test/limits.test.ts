import {
  execute,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  getIntrospectionQuery,
  parse,
  type GraphQLSchema as Schema,
  specifiedRules,
  validate,
} from 'graphql';
import { describe, expect, it, vi } from 'vitest';
import {
  createLimitsRule,
  DEFAULT_INTROSPECTION_LIMITS,
  DEFAULT_MAX_COST,
  DEFAULT_MAX_DEPTH,
  measureOperation,
  type OperationLimits,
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

const measure = (source: string, s: Schema = schema, limits?: Partial<OperationLimits>) => {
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
    limits,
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

  it('REQ-API-007 Q-193 each field costs 1; plain lists multiply their subtree by 10', () => {
    expect(measure('{ node { id } }', spySchema).cost).toBe(2);
    // node 1 + nodes (1 + 10 * (id 1))
    expect(measure('{ node { nodes { id } } }', spySchema).cost).toBe(1 + 1 + 10);
  });

  it('REQ-API-007 Q-193 a plain list counts 10 and a connection counts its first', () => {
    // node 1 + nodes (1 + 10 * id 1) + page (1 + 30 * (edges 1 + node 1 + id 1))
    const source = '{ node { nodes { id } page(first: 30) { edges { node { id } } } } }';
    expect(measure(source, spySchema).cost).toBe(1 + (1 + 10) + (1 + 30 * 3));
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
    // 1 + 1 + 10 * (1 + 10 * (1 + 10 * (1 + 10))) = 11_112
    const result = await runLimited('{ node { nodes { nodes { nodes { nodes { id } } } } } }');
    expect(result.errors?.map((e) => e.message)).toEqual([
      'Query cost 11112 exceeds the limit of 10000',
    ]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('REQ-API-007 the cost limit is configurable', async () => {
    spy.mockClear();
    const result = await runLimited('{ node { nodes { id } } }', spySchema, 11);
    expect(result.errors?.[0]?.message).toBe('Query cost 12 exceeds the limit of 11');
    expect(spy).not.toHaveBeenCalled();
  });

  it('REQ-API-007 nested fan-out fragments are rejected quickly', () => {
    // Each fragment spreads the next ten times: 10^8 fields once expanded, a few lines as text.
    const levels = 9;
    const spreads = (i: number) => ` ...F${i}`.repeat(10);
    const fragments = Array.from({ length: levels }, (_, i) =>
      i === levels - 1
        ? `fragment F${i} on Node { id }`
        : `fragment F${i} on Node {${spreads(i + 1)} }`,
    ).join('\n');
    const started = performance.now();
    const errors = validate(spySchema, parse(`{ node { ...F0 } }\n${fragments}`), [
      createLimitsRule(),
    ]);
    // Generous: the memoised walk takes well under a millisecond.
    expect(performance.now() - started).toBeLessThan(2000);
    expect(errors.map((e) => e.message)).toEqual([
      expect.stringMatching(/^Query cost \d+ exceeds the limit of 10000$/),
    ]);
  });

  it('REQ-API-007 a fragment is measured once wherever it is spread', () => {
    const source = `{ node { ...A n: node { ...A } } }
      fragment A on Node { id nodes { id } }`;
    // node 1 + A (1 + 1 + 10) + n (1 + A 12) = 1 + 12 + 13
    expect(measure(source, spySchema)).toMatchObject({ depth: 4, cost: 26 });
  });

  it('REQ-API-007 a fragment cycle ends the walk', () => {
    const source = `{ node { ...A } }
      fragment A on Node { id ...B }
      fragment B on Node { node { ...A } }`;
    // node 1 + A (id 1 + B (node 1 + the cycle, counted as empty))
    expect(measure(source, spySchema)).toMatchObject({ depth: 2, cost: 3 });
  });

  it('REQ-API-007 the walk stops once a limit is passed', () => {
    const source = `{ node { ${'node { '.repeat(30)}id${' }'.repeat(30)} } }`;
    const { depth } = measure(source, spySchema, { maxDepth: 10, maxCost: 10_000 });
    expect(depth).toBeGreaterThan(10);
  });

  it('REQ-API-007 a page of 0 still counts its subtree once', () => {
    expect(measure('{ node { page(first: 0) { edges { node { id } } } } }', spySchema).cost).toBe(
      5,
    );
  });

  // __schema, types, then five `fields { type` pairs and `name`: 13 levels.
  const DEEP_INTROSPECTION = `{ __schema { types { ${'fields { type { '.repeat(5)}name${' } }'.repeat(5)} } } }`;

  it('REQ-API-007 without an allowance a 13-level introspection query breaks the depth limit', () => {
    const errors = validate(schema, parse(DEEP_INTROSPECTION), [createLimitsRule()]);
    expect(errors.map((e) => e.message)).toEqual(['Query depth 13 exceeds the limit of 10']);
  });

  it('REQ-API-007 without an allowance aliased introspection fields count toward cost', () => {
    const one = (i: number) => `a${i}: __type(name: "Query") { name } t${i}: __typename`;
    const source = `{ ${Array.from({ length: 40 }, (_, i) => one(i)).join(' ')} }`;
    // 40 * (__type 2 + __typename 1)
    expect(measure(source)).toMatchObject({ depth: 2, cost: 120 });
    const errors = validate(schema, parse(source), [createLimitsRule({ maxCost: 100 })]);
    // The walk stops at the first alias that passes the limit.
    expect(errors.map((e) => e.message)).toEqual(['Query cost 101 exceeds the limit of 100']);
  });

  it('REQ-API-007 with the development allowance the standard introspection query validates', () => {
    const query = getIntrospectionQuery({
      descriptions: true,
      specifiedByUrl: true,
      directiveIsRepeatable: true,
      schemaDescription: true,
      inputValueDeprecation: true,
    });
    const rule = createLimitsRule({ introspection: DEFAULT_INTROSPECTION_LIMITS });
    expect(validate(schema, parse(query), [rule])).toEqual([]);
  });

  it('REQ-API-007 the development allowance still bounds introspection depth and cost', () => {
    const rule = createLimitsRule({ introspection: DEFAULT_INTROSPECTION_LIMITS });
    const deep = `{ __schema { types { ${'ofType { '.repeat(13)}name${' }'.repeat(13)} } } }`;
    expect(validate(schema, parse(deep), [rule]).map((e) => e.message)).toEqual([
      'Introspection depth 16 exceeds the limit of 15',
    ]);
    expect(validate(schema, parse(DEEP_INTROSPECTION), [rule]).map((e) => e.message)).toEqual([
      expect.stringMatching(/^Introspection cost \d+ exceeds the limit of 75000$/),
    ]);
    // Aliased copies of the standard query add up.
    const query = getIntrospectionQuery();
    const body = query.slice(query.indexOf('__schema'), query.indexOf('fragment FullType'));
    const twice = `query Twice { a: ${body.trim().replace(/}\s*$/, '')} b: ${body
      .trim()
      .replace(/}\s*$/, '')} }${query.slice(query.indexOf('fragment FullType'))}`;
    expect(validate(schema, parse(twice), [rule]).map((e) => e.message)).toEqual([
      expect.stringMatching(/^Introspection cost \d+ exceeds the limit of 75000$/),
    ]);
    // Ordinary fields keep the ordinary limits beside the allowance.
    expect(validate(spySchema, parse(nested(11)), [rule]).map((e) => e.message)).toEqual([
      'Query depth 11 exceeds the limit of 10',
    ]);
  });

  it('REQ-API-007 the real schema: a partner page with groups is within both limits', () => {
    const { depth, cost } = measure(
      '{ partners(first: 20) { edges { node { id groups { id } } } } }',
    );
    expect(depth).toBeLessThanOrEqual(DEFAULT_MAX_DEPTH);
    expect(cost).toBeLessThanOrEqual(DEFAULT_MAX_COST);
  });
});
