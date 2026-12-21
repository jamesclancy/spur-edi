import { SpurError } from '@spur/domain';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type FieldAddress,
  type Path,
  type PathFilter,
  type PathStep,
  parseFieldAddress,
  parsePath,
  printFieldAddress,
  printPath,
} from '../src/index.ts';

const step = (name: string, filters: PathFilter[] = [], index?: PathStep['index']): PathStep => ({
  name,
  filters,
  ...(index === undefined ? {} : { index }),
});

describe('section-9 paths (AC1)', () => {
  const cases: Array<[string, Path]> = [
    ['BGM', { steps: [step('BGM')] }],
    ['SG25/LIN', { steps: [step('SG25'), step('LIN')] }],
    [
      'SG25/LIN[1082=10]/QTY[C186.6063=21]',
      {
        steps: [
          step('SG25'),
          step('LIN', [{ address: { field: '1082' }, op: '=', value: '10' }]),
          step('QTY', [{ address: { field: 'C186', sub: '6063' }, op: '=', value: '21' }]),
        ],
      },
    ],
    [
      'DTM[C507.2005=137]',
      {
        steps: [step('DTM', [{ address: { field: 'C507', sub: '2005' }, op: '=', value: '137' }])],
      },
    ],
    ['SG2[last]/NAD', { steps: [step('SG2', [], 'last'), step('NAD')] }],
  ];
  it.each(cases)('section-9 paths parses %s', (text, ast) => {
    expect(parsePath(text)).toEqual(ast);
  });

  it.each([
    [
      'LIN[1082=10][2]',
      { steps: [step('LIN', [{ address: { field: '1082' }, op: '=', value: '10' }], 2)] },
    ],
    [
      'LIN[1082!=10]',
      { steps: [step('LIN', [{ address: { field: '1082' }, op: '!=', value: '10' }])] },
    ],
    [
      'X[C516[2].5025=a b/c[d]',
      {
        steps: [
          step('X', [
            { address: { field: 'C516', repeat: 2, sub: '5025' }, op: '=', value: 'a b/c[d' },
          ]),
        ],
      },
    ],
    [
      "X[1004='x]y']",
      { steps: [step('X', [{ address: { field: '1004' }, op: '=', value: 'x]y' }])] },
    ],
    [
      'X[1004="it\'s"]',
      { steps: [step('X', [{ address: { field: '1004' }, op: '=', value: "it's" }])] },
    ],
    ["X[1004='']", { steps: [step('X', [{ address: { field: '1004' }, op: '=', value: '' }])] }],
    ['X[last=1]', { steps: [step('X', [{ address: { field: 'last' }, op: '=', value: '1' }])] }],
    ['ns:Order/@id-x_1[12]', { steps: [step('ns:Order'), step('@id-x_1', [], 12)] }],
  ])('section-9 paths parses extended form %s (Q-029, SPEC-Q-079)', (text, ast) => {
    expect(parsePath(text)).toEqual(ast);
  });

  it('section-9 paths returns frozen ASTs', () => {
    const ast = parsePath('A[1=2]/B');
    expect(Object.isFrozen(ast)).toBe(true);
    expect(Object.isFrozen(ast.steps)).toBe(true);
    expect(Object.isFrozen(ast.steps[0])).toBe(true);
    expect(Object.isFrozen(ast.steps[0]?.filters[0]?.address)).toBe(true);
  });
});

function expectMappingError(fn: () => unknown, column: number): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SpurError);
  const error = caught as SpurError;
  expect(error.code).toBe('MAPPING_ERROR');
  expect(error.details?.column).toBe(column);
  expect(error.message).toContain(`column ${column}`);
}

describe('section-9 paths rejects malformed paths (AC2, REQ-CON-004, Q-029)', () => {
  const cases: Array<[string, string, number]> = [
    ['empty path', '', 1],
    ['empty step', 'SG25//LIN', 6],
    ['leading slash', '/BGM', 1],
    ['trailing slash', 'SG25/', 6],
    ['unclosed [ after filter', 'LIN[1082=10', 12],
    ['unclosed [ after index', 'SG2[last', 9],
    ['unclosed [ alone', 'LIN[', 5],
    ['unclosed quoted literal', "LIN[1082='10]", 10],
    ['missing literal', 'LIN[1082=]', 10],
    ['missing literal at end', 'LIN[1082=', 10],
    ['unknown operator <', 'LIN[1082<10]', 9],
    ['unknown operator ==', 'LIN[1082==10]', 10],
    ['missing operator', 'QTY[C186]', 9],
    ['zero index', 'LIN[0]', 5],
    ['leading-zero index', 'LIN[01]', 5],
    ['negative index', 'LIN[-1]', 7],
    ['non-integer index', 'LIN[1.5]', 8],
    ['index before a filter', 'LIN[2][1082=10]', 7],
    ['two indexes', 'LIN[1][2]', 7],
    ['invalid field address: empty', 'LIN[=10]', 5],
    ['invalid field address: empty sub', 'QTY[C186.=21]', 10],
    ['invalid field address: zero repeat', 'X[C516[0].5025=1]', 8],
    ['invalid field address: unclosed repeat', 'X[C516[1.5025=1]', 9],
    ['unexpected character after step', 'BGM x', 4],
    ['unexpected character after filter', 'LIN[1082=10]x', 13],
    ['reserved step name (SPEC-Q-079)', 'SG25/__proto__', 6],
    ['reserved field id in a filter (SPEC-Q-079)', 'LIN[__proto__=1]', 5],
    ['reserved sub-field id in a filter (SPEC-Q-079)', 'QTY[C186.__proto__=1]', 10],
    ['index above the safe integer range', 'A[99999999999999999999]', 3],
  ];
  it.each(cases)('section-9 paths rejects %s', (_label, text, column) => {
    expectMappingError(() => parsePath(text), column);
  });

  it('section-9 paths error messages do not echo the path text (REQ-CON-008)', () => {
    expect(() => parsePath('LIN[1082=SECRET')).toThrow(
      /^Invalid path at column 16: expected '\]'$/,
    );
  });
});

describe('section-9 field addresses (AC2, AC5)', () => {
  it.each<[string, FieldAddress]>([
    ['1004', { field: '1004' }],
    ['C002.1001', { field: 'C002', sub: '1001' }],
    ['C516[1].5025', { field: 'C516', repeat: 1, sub: '5025' }],
    ['1004[2]', { field: '1004', repeat: 2 }],
  ])('section-9 field addresses parses %s', (text, ast) => {
    expect(parseFieldAddress(text)).toEqual(ast);
    expect(printFieldAddress(ast)).toBe(text);
  });

  it.each<[string, string, number]>([
    ['empty', '', 1],
    ['trailing dot', 'C002.', 6],
    ['zero repeat', 'C516[0].5025', 6],
    ['unclosed repeat', 'C516[1', 7],
    ['trailing text', 'C002.1001.x', 10],
    ['bad character', '10 04', 3],
    ['reserved field id (SPEC-Q-079)', '__proto__', 1],
    ['reserved field id with a sub-field (SPEC-Q-079)', '__proto__.x', 1],
    ['reserved sub-field id (SPEC-Q-079)', 'C1.__proto__', 4],
    ['repeat above the safe integer range', 'C516[9007199254740993]', 6],
  ])('section-9 field addresses rejects %s', (_label, text, column) => {
    expectMappingError(() => parseFieldAddress(text), column);
  });

  it('section-9 field address errors are named as such', () => {
    expect(() => parseFieldAddress('')).toThrow(/^Invalid field address at column 1/);
  });
});

const nameArb = fc.stringMatching(/^[A-Za-z0-9_:@-]{1,6}$/);
const addressArb: fc.Arbitrary<FieldAddress> = fc.record(
  { field: nameArb, repeat: fc.integer({ min: 1, max: 50 }), sub: nameArb },
  { requiredKeys: ['field'] },
);
const literalArb = fc
  .string({ maxLength: 8 })
  .filter((value) => !(value.includes("'") && value.includes('"')));
const filterArb: fc.Arbitrary<PathFilter> = fc.record({
  address: addressArb,
  op: fc.constantFrom('=' as const, '!=' as const),
  value: literalArb,
});
const stepArb: fc.Arbitrary<PathStep> = fc.record(
  {
    name: nameArb,
    filters: fc.array(filterArb, { maxLength: 3 }),
    index: fc.oneof(fc.integer({ min: 1, max: 999 }), fc.constant('last' as const)),
  },
  { requiredKeys: ['name', 'filters'] },
);
const pathArb: fc.Arbitrary<Path> = fc.record({
  steps: fc.array(stepArb, { minLength: 1, maxLength: 4 }),
});

describe('section-9 paths printer', () => {
  it('section-9 paths property: parsePath(printPath(ast)) equals ast', () => {
    fc.assert(
      fc.property(pathArb, (ast) => {
        expect(parsePath(printPath(ast))).toEqual(ast);
      }),
      { numRuns: 1000 },
    );
  });

  it('section-9 paths printer quotes literals the bare form cannot carry (SPEC-Q-079)', () => {
    const lit = (value: string): Path => ({
      steps: [step('X', [{ address: { field: '1' }, op: '=', value }])],
    });
    expect(printPath(lit('10'))).toBe('X[1=10]');
    expect(printPath(lit(''))).toBe("X[1='']");
    expect(printPath(lit('a]'))).toBe("X[1='a]']");
    expect(printPath(lit('=a'))).toBe("X[1='=a']");
    expect(printPath(lit("'a"))).toBe('X[1="\'a"]');
    expect(() => printPath(lit('\'"'))).toThrow(SpurError);
  });
});
