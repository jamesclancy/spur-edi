import { ERROR_CODES } from '@spur/domain';
import {
  type EffectiveGrammar,
  GrammarCache,
  grammarSource,
  loadGrammar,
  parseFormat,
  validateGrammar,
} from '@spur/grammar';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  addPath,
  buildTree,
  type CodecGrammar,
  CodecRegistry,
  codeListLookup,
  createFieldValidator,
  createIssue,
  describeIssue,
  type EditypeCodec,
  type FieldValue,
  fixedCodec,
  formatIssue,
  hasErrors,
  ISSUE_KINDS,
  type Issue,
  type IssueKind,
  issueSeverity,
  matchesFormat,
  NO_CODE_LISTS,
  type Node,
  parseDocument,
  type RecordToken,
  removePath,
  serializeDocument,
  validateTree,
} from '../src/index.ts';
import { matchFormat } from '../src/validate/date-format.ts';
import { fixedGrammar } from './fixed-grammar.ts';
import { LENIENT, STRICT, VALID_HDR, validationGrammar, vtree } from './validation-grammar.ts';

const codeLists = codeListLookup([
  { code: 'list_a', entries: { X: {}, Y: {}, '220': {} } },
  { code: 'list_b', entries: {} },
]);

const strict = validationGrammar(STRICT);
const lenient = validationGrammar(LENIENT);

const check = (tree: Node, grammar = strict, mode: 'parse' | 'serialize' = 'parse'): Issue[] =>
  validateTree(tree, grammar, { codeLists, mode });

const hdr = (fields: Record<string, FieldValue>, grammar = strict): Issue[] =>
  check(vtree(fields), grammar);

const only = (issues: readonly Issue[]): Issue => {
  expect(issues).toHaveLength(1);
  return issues[0] as Issue;
};

/** Tokens for the validation grammar, numbered as segments 1..n, 10 bytes apart. */
const tokens = (records: [string, RecordToken['fields']][]): RecordToken[] =>
  records.map(([id, fields], i) => ({ id, fields, segment: i + 1, offset: i * 10 }));

const VALID_TOKENS: [string, RecordToken['fields']][] = [
  ['HDR', VALID_HDR],
  ['LIN', { L1: '1' }],
  ['QTY', { Q1: '2' }],
];

describe('validateTree: valid trees', () => {
  it('REQ-GRM-004 a tree that satisfies the grammar has no issues', () => {
    expect(
      hdr({
        A1: 'Abc def',
        N1: '-1234',
        R1: '-12.34',
        R2: '.5',
        D1: '20240229',
        D2: '261221',
        D3: '26-12-21',
        T1: '2359',
        T2: '1200',
        T3: '23:59:59',
        C1: 'Y',
        B1: '\u0000\u00ff',
        RP: ['a', 'b'],
        C9: { S1: 'X', S2: '1.5' },
        'C9[2]': { S1: 'Y' },
        C8: { S1: '', other: '' },
        UNKNOWN: 'ignored',
      }),
    ).toEqual([]);
  });

  it('REQ-GRM-004 empty values count as absent, so optional empty fields pass', () => {
    expect(hdr({ A1: '', RP: ['a', '', ''], C1: '' })).toEqual([]);
  });

  it('REQ-GRM-004 a decimal comma grammar accepts comma decimals and rejects points', () => {
    const comma = validationGrammar(STRICT, ',');
    expect(hdr({ R1: '1,25' }, comma)).toEqual([]);
    expect(only(hdr({ R1: '1.25' }, comma)).kind).toBe('field.badType');
  });
});

// AC2: one row per issue kind validateTree raises, with the section 8 code and the message.
const FIELD_CASES: {
  kind: IssueKind;
  fields: Record<string, FieldValue>;
  field: string;
  message: string;
  code?: string;
}[] = [
  {
    kind: 'field.missing',
    fields: { K1: '' },
    field: 'K1',
    message: 'Mandatory field K1 of record HDR is missing',
  },
  {
    kind: 'field.missing',
    fields: { C9: { S2: '1' } },
    field: 'C9.S1',
    message: 'Mandatory field C9.S1 of record HDR is missing',
  },
  {
    kind: 'field.tooShort',
    fields: { K1: 'A' },
    field: 'K1',
    message: 'Field K1 of record HDR is shorter than the minimum of 2 characters',
  },
  {
    kind: 'field.tooLong',
    fields: { K1: 'ABCDEF' },
    field: 'K1',
    message: 'Field K1 of record HDR is longer than the maximum of 5 characters',
  },
  {
    kind: 'field.tooLong',
    fields: { R1: '12345.67' },
    field: 'R1',
    message: 'Field R1 of record HDR is longer than the maximum of 6 characters',
  },
  {
    kind: 'field.badType',
    fields: { A1: 'AB1' },
    field: 'A1',
    message: 'Field A1 of record HDR is not a valid A (alphabetic) value',
  },
  {
    kind: 'field.badType',
    fields: { N1: '1.5' },
    field: 'N1',
    message: 'Field N1 of record HDR is not a valid N (integer) value',
  },
  {
    kind: 'field.badType',
    fields: { R2: '1.' },
    field: 'R2',
    message: 'Field R2 of record HDR is not a valid R (decimal) value',
  },
  {
    kind: 'field.badType',
    fields: { D2: '2026-12-21' },
    field: 'D2',
    message: 'Field D2 of record HDR is not a valid DT (date) value',
  },
  {
    kind: 'field.badType',
    fields: { T2: '12:00' },
    field: 'T2',
    message: 'Field T2 of record HDR is not a valid TM (time) value',
  },
  {
    kind: 'field.tooManyDecimals',
    fields: { R1: '1.234' },
    field: 'R1',
    message: 'Field R1 of record HDR has more than 2 decimal places',
  },
  {
    kind: 'field.tooManyDecimals',
    fields: { C9: { S1: 'X', S2: '.25' } },
    field: 'C9.S2',
    message: 'Field C9.S2 of record HDR has more than 1 decimal places',
  },
  {
    kind: 'field.badFormat',
    fields: { D1: '20261321' },
    field: 'D1',
    message: 'Field D1 of record HDR does not match the format CCYYMMDD',
  },
  {
    kind: 'field.badFormat',
    fields: { T1: '2460' },
    field: 'T1',
    message: 'Field T1 of record HDR does not match the format HHmm',
  },
  {
    kind: 'field.tooManyRepeats',
    fields: { RP: ['a', 'b', 'c'] },
    field: 'RP',
    message: 'Field RP of record HDR repeats more than 2 times',
  },
  {
    kind: 'field.tooManyRepeats',
    fields: { 'C9[3]': { S1: 'X' } },
    field: 'C9',
    message: 'Field C9 of record HDR repeats more than 2 times',
  },
  {
    kind: 'field.badShape',
    fields: { K1: { a: 'b' } },
    field: 'K1',
    message: 'Field K1 of record HDR must be a simple field',
  },
  {
    kind: 'field.badShape',
    fields: { C9: { S1: 'X' }, 'C9[2]': 'flat' },
    field: 'C9[2]',
    message: 'Field C9[2] of record HDR must be a composite field',
  },
  {
    kind: 'field.badCode',
    fields: { C1: 'Q' },
    field: 'C1',
    message: 'Field C1 of record HDR holds a code that is not in code list list_a',
  },
  {
    kind: 'field.badCode',
    fields: { 'C9[2]': { S1: 'Q' } },
    field: 'C9[2].S1',
    message: 'Field C9[2].S1 of record HDR holds a code that is not in code list list_a',
  },
  {
    kind: 'codeList.missing',
    fields: { X1: 'A' },
    field: 'X1',
    message: 'Code list list_missing used by field X1 of record HDR is not configured',
    code: 'CONFIG_INVALID',
  },
];

describe('validateTree: issue kinds (AC2)', () => {
  it.each(FIELD_CASES)(
    'REQ-ENG-007 REQ-CON-004 $kind at $field has its code and message',
    ({ kind, fields, field, message, code }) => {
      const issue = only(hdr(fields));
      expect(issue).toEqual({
        code: code ?? 'FIELD_INVALID',
        severity: 'error',
        kind,
        message,
        recordId: 'HDR',
        nodePath: 'HDR[1]',
        field,
      });
      expect(ISSUE_KINDS[kind].code).toBe(issue.code);
    },
  );

  it('REQ-ENG-007 a simple repeated field is addressed per repetition', () => {
    expect(only(hdr({ RP: ['a', 'long'] })).field).toBe('RP[2]');
  });

  it('REQ-ENG-007 structure kinds come from the catalogue with their code and message', () => {
    const grammar = strict;
    const cases: [RecordToken[], IssueKind, string][] = [
      [
        tokens([['LIN', { L1: '1' }]]),
        'record.missing',
        'Mandatory record HDR occurs 0 times, at least 1 required',
      ],
      [
        tokens([...VALID_TOKENS, ['FTX', {}]]),
        'record.unknown',
        'Record FTX is not defined in the grammar structure',
      ],
      [
        tokens([...VALID_TOKENS, ['HDR', VALID_HDR]]),
        'record.outOfOrder',
        'Record HDR is out of order',
      ],
      [
        tokens([
          ...VALID_TOKENS,
          ...Array.from({ length: 5 }, (): [string, RecordToken['fields']] => ['QTY', { Q1: '1' }]),
        ]),
        'record.tooMany',
        'Record QTY repeats more than 5 times',
      ],
      [
        tokens([
          ['HDR', VALID_HDR],
          ...Array.from(
            { length: 10 },
            () => ['LIN', { L1: '1' }] as [string, RecordToken['fields']],
          ),
        ]),
        'group.tooMany',
        'Group G1 repeats more than 9 times',
      ],
    ];
    for (const [input, kind, message] of cases) {
      const issues = buildTree(grammar, input).issues.filter((i) => i.kind === kind);
      expect(issues.length, kind).toBeGreaterThan(0);
      const issue = issues[0] as Issue;
      expect(issue.code).toBe('PARSE_STRUCTURE');
      expect(issue.message).toBe(message);
    }
  });

  it('REQ-ENG-007 group.missing names the group and its first record', () => {
    const issue = createIssue(
      'group.missing',
      { recordId: 'LIN', group: 'G1', count: 0, min: 1 },
      { nodePath: 'G1[1]' },
      { grammar: strict.grammar },
    );
    expect(issue).toMatchObject({
      code: 'PARSE_STRUCTURE',
      severity: 'error',
      recordId: 'LIN',
      message: 'Mandatory group G1 occurs 0 times, at least 1 required',
    });
  });

  it('REQ-ENG-007 envelope kinds, raised by codecs, carry ENVELOPE_INVALID and safe messages', () => {
    const grammar = strict.grammar;
    expect(
      createIssue(
        'envelope.countMismatch',
        { recordId: 'UNT', counted: 'segments' },
        { nodePath: 'UNT[1]', segment: 9, offset: 120 },
        { grammar },
      ),
    ).toEqual({
      code: 'ENVELOPE_INVALID',
      severity: 'error',
      kind: 'envelope.countMismatch',
      message: 'The count in trailer UNT does not match the segments counted',
      recordId: 'UNT',
      nodePath: 'UNT[1]',
      segment: 9,
      offset: 120,
    });
    expect(
      createIssue(
        'envelope.referenceMismatch',
        { recordId: 'UNT', header: 'UNH' },
        { nodePath: 'UNT[1]' },
        { grammar },
      ).message,
    ).toBe('The control reference in trailer UNT does not match header UNH');
  });
});

describe('locations (AC1, AC9)', () => {
  it('REQ-GRM-004 every catalogue kind carries code, record id, node path and its field address', () => {
    for (const [kind, spec] of Object.entries(ISSUE_KINDS) as [
      IssueKind,
      (typeof ISSUE_KINDS)[IssueKind],
    ][]) {
      expect(ERROR_CODES, kind).toContain(spec.code);
      const params = {
        recordId: 'REC',
        field: 'C1.S1',
        min: 1,
        max: 2,
        count: 0,
        type: 'AN',
        decimals: 2,
        format: 'CCYY',
        codeList: 'L',
        expected: 'simple',
        group: 'G',
        counted: 'segments',
        header: 'HDR',
        transactionSetId: 'ZZ1',
      } as never;
      const issue = createIssue(kind, params, { nodePath: 'G[1]/REC[2]' }, { grammar: {} });
      expect(issue.code).toBe(spec.code);
      expect(issue.recordId).toBe('REC');
      expect(issue.nodePath).toBe('G[1]/REC[2]');
      expect(issue.kind).toBe(kind);
      if (spec.subject === 'field') expect(issue.field).toBe('C1.S1');
      else expect(issue.field).toBeUndefined();
      expect(issue.message).not.toContain('undefined');
    }
  });

  it('REQ-GRM-004 issues found while parsing carry segment number and byte offset', () => {
    const built = buildTree(
      strict,
      tokens([
        ['HDR', { ...VALID_HDR, K1: 'TOO-LONG' }],
        ['LIN', { L1: 'x' }],
        ['QTY', { Q1: '1' }],
        ['LIN', { L1: '2' }],
        ['QTY', {}],
      ]),
    );
    const issues = validateTree(built.tree, strict, {
      codeLists,
      mode: 'parse',
      positions: built.positions,
    });
    expect(issues).toEqual([
      expect.objectContaining({
        kind: 'field.tooLong',
        recordId: 'HDR',
        nodePath: 'HDR[1]',
        field: 'K1',
        segment: 1,
        offset: 0,
      }),
      expect.objectContaining({
        kind: 'field.badType',
        recordId: 'LIN',
        nodePath: 'G1[1]/LIN[1]',
        field: 'L1',
        segment: 2,
        offset: 10,
      }),
      expect.objectContaining({
        kind: 'field.missing',
        recordId: 'QTY',
        nodePath: 'G1[2]/QTY[1]',
        field: 'Q1',
        segment: 5,
        offset: 40,
      }),
    ]);
    for (const issue of issues) {
      expect(issue.code).toBeDefined();
      expect(issue.segment).toBeTypeOf('number');
      expect(issue.offset).toBeTypeOf('number');
    }
  });

  it('REQ-GRM-004 Q-034 issues on a tree without source bytes leave segment and offset unset', () => {
    const issues = check(vtree({ K1: '', C1: 'Q', D1: '1' }));
    expect(issues.map((i) => i.kind)).toEqual([
      'field.missing',
      'field.badFormat',
      'field.badCode',
    ]);
    for (const issue of issues) {
      expect(issue).toMatchObject({ recordId: 'HDR', nodePath: 'HDR[1]' });
      expect(issue.field).toBeTypeOf('string');
      expect(issue).not.toHaveProperty('segment');
      expect(issue).not.toHaveProperty('offset');
    }
  });

  it('REQ-GRM-004 node paths number repeated groups and records from 1', () => {
    const tree = vtree({}, [
      {
        rec: 'G1',
        f: {},
        c: [
          { rec: 'LIN', f: { L1: '2' } },
          { rec: 'QTY', f: { Q1: '1' } },
          { rec: 'QTY', f: {} },
        ],
      },
    ]);
    expect(only(check(tree))).toMatchObject({ nodePath: 'G1[2]/QTY[2]', field: 'Q1' });
  });
});

describe('strictness (AC3)', () => {
  it('REQ-GRM-004 unknownRecord: error versus warn', () => {
    const input = tokens([...VALID_TOKENS, ['FTX', {}]]);
    expect(only(buildTree(strict, input).issues).severity).toBe('error');
    expect(only(buildTree(lenient, input).issues).severity).toBe('warning');
  });

  it.each([
    ['length', { K1: 'ABCDEFG' }],
    ['mandatory', { K1: '' }],
    ['codes', { C1: 'Q' }],
  ] as const)('REQ-GRM-004 %s: error versus warn', (_key, fields) => {
    expect(only(hdr(fields, strict)).severity).toBe('error');
    expect(only(hdr(fields, lenient)).severity).toBe('warning');
  });

  it('REQ-GRM-004 kinds without a strictness key stay errors under warn', () => {
    expect(only(hdr({ N1: 'x' }, lenient)).severity).toBe('error');
    expect(issueSeverity('field.badFormat', lenient.grammar)).toBe('error');
  });

  it('REQ-GRM-004 hasErrors is true only when an issue is an error', () => {
    expect(hasErrors(hdr({ C1: 'Q' }, lenient))).toBe(false);
    expect(hasErrors(hdr({ C1: 'Q' }, strict))).toBe(true);
  });

  it('REQ-GRM-004 an unset strictness key counts as error', () => {
    const unset = validationGrammar(undefined);
    expect(only(hdr({ C1: 'Q' }, unset)).severity).toBe('error');
    expect(issueSeverity('record.unknown', {})).toBe('error');
  });
});

describe('code lists (AC4)', () => {
  it('REQ-CL-002 a code in the injected list passes and a code outside it is reported', () => {
    expect(hdr({ C1: '220' })).toEqual([]);
    expect(only(hdr({ C1: '221' }))).toMatchObject({ kind: 'field.badCode', field: 'C1' });
  });

  it('REQ-CL-002 a missing code list is one CONFIG_INVALID issue per tree', () => {
    const tree = vtree({ X1: 'A' }, [{ rec: 'HDR', f: { ...VALID_HDR, X1: 'B' } }]);
    expect(only(check(tree))).toMatchObject({
      code: 'CONFIG_INVALID',
      severity: 'error',
      kind: 'codeList.missing',
      field: 'X1',
    });
  });

  it('REQ-CL-002 every coded field reports missing lists when none are configured', () => {
    const issues = validateTree(vtree({ C1: 'X' }), strict, {
      codeLists: NO_CODE_LISTS,
      mode: 'parse',
    });
    expect(issues.map((i) => [i.code, i.field])).toEqual([['CONFIG_INVALID', 'C1']]);
  });

  it('REQ-CL-002 codeListLookup reads compiled code lists by code and only own entries', () => {
    expect(codeListLookup([{ code: 'list_b', entries: {} }])('list_b')?.has('toString')).toBe(
      false,
    );
    expect(codeLists('list_a')?.has('X')).toBe(true);
    expect(codeLists('nope')).toBeUndefined();
  });
});

describe('no payload content in messages (AC5)', () => {
  it('REQ-CON-008 no message or formatted issue contains the offending value', () => {
    const SENTINEL = 'S3NT1NEL-ZQX';
    const tree = vtree(
      Object.fromEntries(
        ['K1', 'A1', 'N1', 'R1', 'R2', 'D1', 'D2', 'D3', 'T1', 'T2', 'T3', 'C1', 'X1'].map((id) => [
          id,
          SENTINEL,
        ]),
      ),
      [{ rec: 'HDR', f: { K1: 'AB', C9: { S1: SENTINEL, S2: SENTINEL }, RP: [SENTINEL] } }],
    );
    const issues = check(tree);
    expect(issues.length).toBeGreaterThan(12);
    for (const issue of [...issues, ...check(tree, strict, 'serialize')]) {
      expect(issue.message).not.toContain(SENTINEL);
      expect(formatIssue(issue)).not.toContain(SENTINEL);
      expect(JSON.stringify(describeIssue(issue))).not.toContain(SENTINEL);
      expect(JSON.stringify(issue)).not.toContain(SENTINEL);
    }
  });
});

describe('serialize mode (AC6)', () => {
  it('REQ-GRM-004 a missing required field in an output tree is SERIALIZE_INVALID', () => {
    const issue = only(check(vtree({ K1: '' }), strict, 'serialize'));
    expect(issue).toEqual({
      code: 'SERIALIZE_INVALID',
      severity: 'error',
      kind: 'field.missing',
      message: 'Mandatory field K1 of record HDR is missing',
      recordId: 'HDR',
      nodePath: 'HDR[1]',
      field: 'K1',
    });
  });

  it('REQ-GRM-004 serialize mode reports records the grammar does not define', () => {
    const issue = only(check(vtree({}, [{ rec: 'FTX', f: { x: 'y' } }]), strict, 'serialize'));
    expect(issue).toMatchObject({
      code: 'SERIALIZE_INVALID',
      kind: 'record.unknown',
      nodePath: 'FTX[1]',
    });
    expect(check(vtree({}, [{ rec: 'FTX', f: {} }]))).toEqual([]);
  });

  it('REQ-CL-002 a missing code list stays CONFIG_INVALID in serialize mode', () => {
    expect(only(check(vtree({ X1: 'A' }), strict, 'serialize')).code).toBe('CONFIG_INVALID');
  });
});

describe('date and time formats (AC8)', () => {
  it.each([
    ['20261221', 'CCYYMMDD', true],
    ['20261321', 'CCYYMMDD', false],
    ['261221', 'CCYYMMDD', false],
    ['2359', 'HHmm', true],
    ['2460', 'HHmm', false],
    ['2400', 'HHmm', false],
    ['20240229', 'CCYYMMDD', true],
    ['20250229', 'CCYYMMDD', false],
    ['20000229', 'CCYYMMDD', true],
    ['19000229', 'CCYYMMDD', false],
    ['20260431', 'CCYYMMDD', false],
    ['20260100', 'CCYYMMDD', false],
    ['260229', 'YYMMDD', true],
    ['32', 'DD', false],
    ['31', 'DD', true],
    ['23:59:60', 'HH:mm:SS', false],
    ['23:59:59', 'HH:mm:SS', true],
    ['23-59', 'HH:mm', false],
    ['2026122', 'CCYYMMDD', false],
    ['202612211', 'CCYYMMDD', false],
    ['2026AB21', 'CCYYMMDD', false],
  ])('Q-034 %s against %s is %s', (value, format, ok) => {
    expect(matchesFormat(value, format)).toBe(ok);
  });

  it.each([
    ['1253', 'HHmm[SS[dd]]', true],
    ['125301', 'HHmm[SS[dd]]', true],
    ['12530199', 'HHmm[SS[dd]]', true],
    ['1253019', 'HHmm[SS[dd]]', false],
    ['125360', 'HHmm[SS[dd]]', false],
    ['2500', 'HHmm[SS[dd]]', false],
    ['1299', 'HHmm[SS[dd]]', false],
    ['12530', 'HHmm[SS[dd]]', false],
    ['125301990', 'HHmm[SS[dd]]', false],
    ['12:53', 'HH[:mm]', true],
    ['12', 'HH[:mm]', true],
    ['12:', 'HH[:mm]', false],
    ['00', 'dd', true],
    ['99', 'dd', true],
    ['9A', 'dd', false],
  ])('Q-223 %s against %s (optional parts, hundredths) is %s', (value, format, ok) => {
    expect(matchesFormat(value, format)).toBe(ok);
  });

  /** Steps of the parsed format, for the work bound of the matcher. */
  const programLength = (format: string): number => {
    const parsed = parseFormat(format);
    if ('problem' in parsed) throw new Error(`format ${format} does not parse`);
    return parsed.steps.length;
  };

  it('Q-223 the matcher work is bounded by steps x value length, not 2^optional parts', () => {
    // Eight optional parts side by side: listing every form up front would need 2^8 forms. A
    // (step, position) state can be held once per distinct MM, CCYY and DD read on the way there,
    // hence the small constant factor.
    const format = '[CCYY][YY][MM][DD][HH][mm][SS][dd]';
    for (const value of ['1212121212121212', '12121212121212121', '20240229']) {
      const { steps } = matchFormat(value, format);
      expect(steps).toBeLessThanOrEqual(2 * (programLength(format) + 1) * (value.length + 1));
    }
  });

  it('Q-223 optional parts nested 500 deep, past the loader limits, stay cheap', () => {
    const format = `HHmm${'[:'.repeat(500)}SS${']'.repeat(500)}`;
    const value = `1253${':'.repeat(500)}01`;
    const bound = (programLength(format) + 1) * (value.length + 1);
    expect(matchFormat(value, format)).toMatchObject({ matched: true });
    expect(matchFormat(value, format).steps).toBeLessThanOrEqual(bound);
    expect(matchFormat(`${value}9`, format)).toMatchObject({ matched: false });
    expect(matchFormat(`${value}9`, format).steps).toBeLessThanOrEqual(bound);
  });

  it('Q-223 a format outside the language matches nothing and does no work', () => {
    expect(matchFormat('1253', `HHmm${'[:]'.repeat(22)}`)).toEqual({ matched: false, steps: 0 });
    expect(matchFormat('12', 'HH[')).toEqual({ matched: false, steps: 0 });
  });

  it('Q-034 validateTree applies format to DT and TM fields', () => {
    expect(hdr({ D1: '20261221', T1: '2359' })).toEqual([]);
    expect(hdr({ D1: '20261321' }).map((i) => i.kind)).toEqual(['field.badFormat']);
    expect(hdr({ D1: '261221' }).map((i) => i.kind)).toEqual(['field.badFormat']);
    expect(hdr({ T1: '2460' }).map((i) => i.kind)).toEqual(['field.badFormat']);
  });
});

describe('formatter', () => {
  it('REQ-ENG-007 renders severity, code, message and location from the structured fields', () => {
    const issue = createIssue(
      'field.tooLong',
      { recordId: 'BGM', field: '1004', max: 35 },
      { nodePath: 'BGM[1]', segment: 2, offset: 30 },
      { grammar: {} },
    );
    expect(formatIssue(issue)).toBe(
      'error FIELD_INVALID: Field 1004 of record BGM is longer than the maximum of 35 characters (at BGM[1] 1004, segment 2, byte 30)',
    );
    expect(describeIssue(issue)).toEqual({
      severity: 'error',
      code: 'FIELD_INVALID',
      message: issue.message,
      location: 'BGM[1] 1004, segment 2, byte 30',
      help: 'A field value breaks its grammar rule (length, format or code list).',
    });
  });

  it('REQ-ENG-007 falls back to the record id and omits an empty location', () => {
    expect(
      formatIssue({ code: 'PARSE_SYNTAX', severity: 'warning', message: 'm', recordId: 'UNB' }),
    ).toBe('warning PARSE_SYNTAX: m (at UNB)');
    expect(formatIssue({ code: 'PARSE_SYNTAX', severity: 'error', message: 'm' })).toBe(
      'error PARSE_SYNTAX: m',
    );
  });
});

describe('façade hook', () => {
  /** `ID|key=value` lines; writes each record id on a line. */
  const codec: EditypeCodec = {
    editype: 'edifact',
    tokenize(input: Uint8Array, _grammar: CodecGrammar) {
      const records = new TextDecoder()
        .decode(input)
        .split('\n')
        .filter((line) => line !== '')
        .map((line, i): RecordToken => {
          const [id = '', ...pairs] = line.split('|');
          const fields = Object.fromEntries(pairs.map((p) => p.split('=') as [string, string]));
          return { id, fields, segment: i + 1, offset: i * 100 };
        });
      return { records, issues: [] };
    },
    write: (tree) => ({
      bytes: new TextEncoder().encode((tree.c ?? []).map((n) => n.rec).join('\n')),
      issues: [],
    }),
  };
  const registry = new CodecRegistry().register(codec);
  const validateFields = createFieldValidator({ codeLists });

  it('REQ-GRM-004 parseDocument runs the validator with source positions', () => {
    const input = new TextEncoder().encode('HDR|K1=AB|C9=x\nLIN|L1=1\nQTY|Q1=abc\n');
    const parsed = parseDocument(input, strict, { registry, validateFields });
    expect(parsed.issues).toEqual([
      expect.objectContaining({ kind: 'field.badShape', field: 'C9', segment: 1, offset: 0 }),
      expect.objectContaining({ kind: 'field.badType', field: 'Q1', segment: 3, offset: 200 }),
    ]);
  });

  it('REQ-GRM-004 serializeDocument runs the validator in serialize mode', () => {
    const written = serializeDocument(vtree({ K1: '' }), strict, { registry, validateFields });
    expect(only(written.issues)).toMatchObject({ code: 'SERIALIZE_INVALID', field: 'K1' });
  });

  it('REQ-GRM-004 the hook defaults to parse mode when called without a context', () => {
    expect(only(validateFields(vtree({ K1: '' }), strict)).code).toBe('FIELD_INVALID');
  });
});

describe('property: generated valid trees', () => {
  const digits = (min: number, max: number) =>
    fc.stringMatching(new RegExp(`^[0-9]{${min},${max}}$`));
  const date = fc
    .date({
      min: new Date('1900-01-01T00:00:00Z'),
      max: new Date('2099-12-31T00:00:00Z'),
      noInvalidDate: true,
    })
    .map((d) => d.toISOString());
  const header = fc.record(
    {
      K1: fc.stringMatching(/^[A-Za-z0-9 ]{2,5}$/),
      A1: fc.stringMatching(/^[A-Za-z ,.]{1,10}$/),
      N1: fc.tuple(fc.boolean(), digits(1, 4)).map(([neg, d]) => `${neg ? '-' : ''}${d}`),
      R1: fc
        .tuple(fc.boolean(), digits(1, 4), digits(0, 2))
        .map(([neg, i, f]) => `${neg ? '-' : ''}${i}${f === '' ? '' : `.${f}`}`),
      D1: date.map((iso) => iso.slice(0, 10).replaceAll('-', '')),
      D3: date.map((iso) => iso.slice(2, 10)),
      T1: date.map((iso) => iso.slice(11, 16).replace(':', '')),
      T3: date.map((iso) => iso.slice(11, 19)),
      C1: fc.constantFrom('X', 'Y', '220'),
      RP: fc.array(fc.stringMatching(/^[a-z]{1,3}$/), { minLength: 1, maxLength: 2 }),
      C9: fc.record({ S1: fc.constantFrom('X', 'Y'), S2: digits(1, 3) }),
    },
    { requiredKeys: ['K1', 'C9'] },
  );

  it('REQ-GRM-004 a tree generated to satisfy the grammar yields no issues', () => {
    fc.assert(
      fc.property(header, (fields) => {
        expect(check(vtree(fields as Record<string, FieldValue>))).toEqual([]);
      }),
    );
  });
});

describe('groups named like a record (WP-704 review)', () => {
  const EDITYPES = [
    'edifact',
    'x12',
    'xml',
    'json',
    'csv',
    'fixed',
    'raw',
    'idoc',
    'tradacoms',
    'xlsx',
    'template',
  ] as const;

  /** A grammar whose group LINE starts with the record LINE, as IDoc grammars do. */
  const sameNameGrammar = (editype: (typeof EDITYPES)[number]): EffectiveGrammar =>
    loadGrammar(
      `${editype}/GTEST@1`,
      grammarSource([
        validateGrammar({
          grammar: 1,
          editype,
          messageType: 'GTEST',
          version: 1,
          extends: null,
          syntax: {
            strictness: STRICT,
            ...(editype === 'template' ? { template: 'x' } : {}),
          },
          structure: [
            {
              group: 'LINE',
              max: 9,
              children: [
                { record: 'LINE', min: 1, max: 1 },
                { record: 'NOTE', max: 1 },
              ],
            },
          ],
          records: {
            LINE: { fields: [{ id: 'L1', type: 'N', req: true, max: 6, start: 1, length: 6 }] },
            NOTE: { fields: [{ id: 'T1', type: 'AN', start: 1, length: 6 }] },
          },
        }),
      ]),
      new GrammarCache(),
    ).compiled;

  const lineTree = (line: Record<string, FieldValue>): Node => ({
    rec: 'GTEST',
    f: {},
    c: [
      {
        rec: 'LINE',
        f: {},
        c: [
          { rec: 'LINE', f: line },
          { rec: 'NOTE', f: { T1: 'x' } },
        ],
      },
    ],
  });

  for (const editype of EDITYPES) {
    it(`REQ-GRM-004 ${editype}: a valid tree with a same-named group and record has no issues`, () => {
      const grammar = sameNameGrammar(editype);
      expect(check(lineTree({ L1: '10' }), grammar)).toEqual([]);
      expect(check(lineTree({ L1: '10' }), grammar, 'serialize')).toEqual([]);
    });

    it(`REQ-GRM-004 ${editype}: the record inside a same-named group still reports field.missing`, () => {
      const issue = only(check(lineTree({}), sameNameGrammar(editype)));
      expect(issue).toMatchObject({
        kind: 'field.missing',
        recordId: 'LINE',
        nodePath: 'LINE[1]/LINE[1]',
        field: 'L1',
      });
    });
  }

  describe('a record named like a group that a script gave children (PR #360 review)', () => {
    const scriptTree = (build: (root: Node) => void): Node => {
      const root: Node = { rec: 'GTEST', f: {} };
      build(root);
      return root;
    };
    const hasChildren = (nodePath: string) =>
      expect.objectContaining({
        code: 'SERIALIZE_INVALID',
        kind: 'record.hasChildren',
        severity: 'error',
        recordId: 'LINE',
        nodePath,
      });
    const badL1 = (nodePath: string) =>
      expect.objectContaining({ kind: 'field.badType', recordId: 'LINE', nodePath, field: 'L1' });

    for (const editype of EDITYPES) {
      const grammar = sameNameGrammar(editype);

      it(`REQ-GRM-004 Q-866 ${editype}: add('LINE', fields) then add('LINE/NOTE') checks the record`, () => {
        const tree = scriptTree((root) => {
          addPath(root, 'LINE', { L1: 'abc' });
          addPath(root, 'LINE/NOTE', { T1: 'x' });
        });
        expect(check(tree, grammar)).toEqual([badL1('LINE[1]')]);
        expect(check(tree, grammar, 'serialize')).toEqual([
          badL1('LINE[1]'),
          hasChildren('LINE[1]'),
        ]);
      });

      it(`REQ-GRM-004 Q-866 ${editype}: a LINE record with fields and an empty c is checked`, () => {
        const tree: Node = { rec: 'GTEST', f: {}, c: [{ rec: 'LINE', f: { RT: 'LINE' }, c: [] }] };
        const missing = expect.objectContaining({
          kind: 'field.missing',
          recordId: 'LINE',
          nodePath: 'LINE[1]',
          field: 'L1',
        });
        expect(check(tree, grammar)).toEqual([missing]);
        expect(check(tree, grammar, 'serialize')).toEqual([missing, hasChildren('LINE[1]')]);
      });

      it(`REQ-GRM-004 ${editype}: control, add('LINE/LINE', fields) reports the bad field only`, () => {
        const tree = scriptTree((root) => addPath(root, 'LINE/LINE', { L1: 'abc' }));
        expect(check(tree, grammar, 'serialize')).toEqual([badL1('LINE[1]/LINE[1]')]);
      });

      it(`REQ-GRM-004 Q-866 ${editype}: a LINE record inside the LINE group with a child is checked`, () => {
        const tree = scriptTree((root) => {
          addPath(root, 'LINE/LINE', { L1: 'abc' });
          addPath(root, 'LINE/LINE/NOTE');
        });
        expect(check(tree, grammar)).toEqual([badL1('LINE[1]/LINE[1]')]);
        expect(check(tree, grammar, 'serialize')).toEqual([
          badL1('LINE[1]/LINE[1]'),
          hasChildren('LINE[1]/LINE[1]'),
        ]);
      });
    }
  });
});

describe('records with children in mapping output (PR #360 review)', () => {
  const acme = fixedGrammar();
  const fixedRegistry = new CodecRegistry().register(fixedCodec);
  const validateFields = createFieldValidator({ codeLists });
  /** HDR without its mandatory orderNumber and with an orderDate that breaks CCYYMMDD. */
  const BAD_HDR = { recordType: 'HDR', orderDate: '2026-12-21' };
  const LINE = { recordType: 'LIN', lineNumber: '1', item: 'WIDGET-9', quantity: '4' };

  const scriptTree = (build: (root: Node) => void): Node => {
    const root: Node = { rec: 'acme_order_v1', f: {} };
    addPath(root, 'HDR', BAD_HDR);
    build(root);
    addPath(root, 'LINES/LIN', LINE);
    return root;
  };

  const hdrIssues = [
    expect.objectContaining({ kind: 'field.missing', nodePath: 'HDR[1]', field: 'orderNumber' }),
    expect.objectContaining({ kind: 'field.badFormat', nodePath: 'HDR[1]', field: 'orderDate' }),
  ];

  it('REQ-GRM-004 Q-866 HDR/LIN added under a record: record.hasChildren, field checks kept', () => {
    const tree = scriptTree((root) => addPath(root, 'HDR/LIN', LINE));
    expect(check(tree, acme)).toEqual(hdrIssues);
    const issues = check(tree, acme, 'serialize');
    expect(issues).toEqual([
      ...hdrIssues,
      expect.objectContaining({
        code: 'SERIALIZE_INVALID',
        kind: 'record.hasChildren',
        severity: 'error',
        message: 'Record HDR must not contain child records or an empty child list',
        recordId: 'HDR',
        nodePath: 'HDR[1]',
      }),
    ]);
    const written = serializeDocument(tree, acme, { registry: fixedRegistry, validateFields });
    expect(written.issues).toEqual(issues);
  });

  it('REQ-GRM-004 Q-866 a record whose only child was removed: record.hasChildren, checks kept', () => {
    const tree = scriptTree((root) => {
      addPath(root, 'HDR/NOTE');
      expect(removePath(root, 'HDR/NOTE')).toBe(1);
    });
    expect(tree.c?.[0]?.c).toEqual([]);
    expect(check(tree, acme)).toEqual(hdrIssues);
    const issues = check(tree, acme, 'serialize');
    expect(issues).toEqual([
      ...hdrIssues,
      expect.objectContaining({
        code: 'SERIALIZE_INVALID',
        kind: 'record.hasChildren',
        severity: 'error',
        message: 'Record HDR must not contain child records or an empty child list',
        recordId: 'HDR',
        nodePath: 'HDR[1]',
      }),
    ]);
    const written = serializeDocument(tree, acme, { registry: fixedRegistry, validateFields });
    expect(written.issues).toEqual(issues);
  });

  it('REQ-GRM-004 children under a record are validated too', () => {
    const tree = scriptTree((root) => addPath(root, 'HDR/LIN', { ...LINE, quantity: 'x' }));
    expect(check(tree, acme)).toEqual([
      ...hdrIssues,
      expect.objectContaining({ kind: 'field.badType', nodePath: 'HDR[1]/LIN[1]' }),
    ]);
  });

  it('REQ-GRM-004 a group instance of a group-only name is still walked as a group', () => {
    expect(
      check(
        scriptTree(() => undefined),
        acme,
        'serialize',
      ),
    ).toEqual(hdrIssues);
  });
});
