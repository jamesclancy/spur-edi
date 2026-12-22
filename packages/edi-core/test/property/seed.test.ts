// WP-112 AC4: a failing property prints its seed, and rerunning with that seed (and path)
// reproduces the failure. Proved with a deliberately broken codec stub.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { treeFromGrammar } from '../../../test-fixtures/src/arbitraries/index.ts';
import {
  CodecRegistry,
  csvCodec,
  type EditypeCodec,
  type Node,
  parseDocument,
  serializeDocument,
  treeEquals,
} from '../../src/index.ts';
import {
  asNode,
  DEFAULT_PROPERTY_RUNS,
  propertyParams,
  propertyTimeout,
  sampleGrammar,
} from './helpers.ts';

/** A CSV codec that drops every `7` it writes: round trips fail for some trees only. */
const broken: EditypeCodec = {
  editype: 'csv',
  tokenize: (input, grammar) => csvCodec.tokenize(input, grammar),
  write(tree, grammar) {
    const written = csvCodec.write(tree, grammar);
    const text = new TextDecoder().decode(written.bytes).replaceAll('7', '');
    return { bytes: new TextEncoder().encode(text), issues: written.issues };
  },
};

const grammar = sampleGrammar('csv');
const roundTripsWith = (codec: EditypeCodec) => {
  const registry = new CodecRegistry().register(codec);
  return fc.property(
    treeFromGrammar(grammar).map((t) => asNode(t)),
    (tree: Node) => {
      const bytes = serializeDocument(tree, grammar, { registry }).bytes;
      return treeEquals(parseDocument(bytes, grammar, { registry }).tree, tree);
    },
  );
};
const roundTrips = roundTripsWith(broken);

interface Failure {
  readonly seed: number;
  readonly path: string;
  readonly tests: number;
  readonly counterexample: string;
}

/** Runs `roundTrips`; returns what the failure message reports (fast-check 5 has no `check`). */
async function failure(params: fc.Parameters<[Node]>): Promise<Failure | undefined> {
  try {
    await fc.assert(roundTrips, params);
    return undefined;
  } catch (e) {
    const message = (e as Error).message;
    const head = /Property failed after (\d+) tests\n\{ seed: (-?\d+), path: "([\d:]+)"/.exec(
      message,
    );
    const counterexample = /Counterexample: (.*)/.exec(message);
    expect(head, 'the failure message names the seed and path').not.toBeNull();
    return {
      tests: Number(head?.[1]),
      seed: Number(head?.[2]),
      path: head?.[3] as string,
      counterexample: counterexample?.[1] as string,
    };
  }
}

describe('WP-112 AC4 seeds', () => {
  it(
    'AC4 a failing property prints its seed and the same seed and path reproduce the counterexample',
    async () => {
      const first = await failure({ numRuns: 200 });
      expect(first, 'the broken codec must fail the round trip').toBeDefined();
      const seed = first?.seed as number;
      // The failure comes from the stub: the counterexample holds a `7`, and the same property
      // with the real CSV codec passes for the same seed.
      expect(first?.counterexample).toContain('7');
      await fc.assert(roundTripsWith(csvCodec), { numRuns: 200, seed });
      // The same seed finds the same failure after the same number of tests.
      const again = await failure({ numRuns: 200, seed });
      expect(again).toEqual(first);
      // Seed and path from the environment replay the shrunk counterexample in one run.
      const replay = await failure(
        propertyParams<[Node]>({
          SPUR_PROPERTY_RUNS: '200',
          SPUR_PROPERTY_SEED: String(seed),
          SPUR_PROPERTY_PATH: first?.path,
        }),
      );
      expect(replay?.tests).toBe(1);
      expect(replay?.counterexample).toBe(first?.counterexample);
    },
    propertyTimeout(200),
  );

  it('AC2 AC3 SPUR_PROPERTY_RUNS sets the case count, 1,000 by default', () => {
    expect(DEFAULT_PROPERTY_RUNS).toBe(1000);
    expect(propertyParams({}).numRuns).toBe(1000);
    expect(propertyParams({ SPUR_PROPERTY_RUNS: '100000' }).numRuns).toBe(100_000);
    expect(propertyParams({ SPUR_PROPERTY_RUNS: 'many' }).numRuns).toBe(1000);
    expect(propertyParams({ SPUR_PROPERTY_SEED: 'x' }).seed).toBeUndefined();
    expect(propertyTimeout(100_000)).toBeGreaterThan(propertyTimeout(1000));
  });
});
