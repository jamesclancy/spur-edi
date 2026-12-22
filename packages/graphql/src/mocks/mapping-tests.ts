import type { ScriptErrorShape, ValidationIssueShape } from '../schema/issues.ts';

// Mapping studio test data of the mock world (CR-027): two staged files, the outcome of each
// seeded test case, and the usage warnings of the seeded mapping. Written for this repo.

const id = (kind: string, n: number) =>
  `${kind.padEnd(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Acme, the first fixture tenant (FIXTURE_IDS.tenant[0]). */
const ACME = id('a1', 1);

/** Staging keys of the seeded files (Q-073 shape, so `resolveUploadKey` accepts them). */
export const MOCK_TEST_FILE_KEYS = {
  ordersInput: `t/${ACME}/uploads/mapping_test_input/${id('fb', 1)}`,
  ordersExpected: `t/${ACME}/uploads/mapping_test_expected/${id('fb', 2)}`,
} as const;

/** A small ORDERS D96A interchange: one order, two lines. */
const ORDERS_D96A = [
  "UNA:+.? '",
  "UNB+UNOC:3+5412345000013:14+5498765000016:14+261201:1000+1001'",
  "UNH+1+ORDERS:D:96A:UN'",
  "BGM+220+PO-1001+9'",
  "DTM+137:20261201:102'",
  "NAD+BY+5412345000013::9'",
  "NAD+SU+5498765000016::9'",
  "LIN+1++5410000000017:EN'",
  "QTY+21:12:PCE'",
  "LIN+2++5410000000024:EN'",
  "QTY+21:6:PCE'",
  "UNS+S'",
  "UNT+11+1'",
  "UNZ+1+1001'",
  '',
].join('\n');

/** The order as the `json/acme_order_v1` tree the seeded mapping should produce. */
export const MOCK_EXPECTED_ORDER = {
  header: {
    orderNumber: 'PO-1001',
    orderDate: '2026-12-01',
    buyer: '5412345000013',
    supplier: '5498765000016',
  },
  lines: {
    line: [
      { lineNumber: 1, item: '5410000000017', quantity: '12', unit: 'PCE' },
      { lineNumber: 2, item: '5410000000024', quantity: '6', unit: 'PCE' },
    ],
  },
} as const;

/**
 * File contents by staging key, for a console mock layer to serve behind the presigned URLs
 * (`https://payloads.mock.invalid/<key>`), so `parseSample` and the output pane have content.
 */
export const MOCK_TEST_FILES: Readonly<Record<string, string>> = {
  [MOCK_TEST_FILE_KEYS.ordersInput]: ORDERS_D96A,
  [MOCK_TEST_FILE_KEYS.ordersExpected]: `${JSON.stringify(MOCK_EXPECTED_ORDER, null, 2)}\n`,
};

/** Ids of the seeded test bench records. */
export const MOCK_TEST_IDS = {
  /** The mapping whose run has one passing, one failing and one error case, and warnings. */
  mapping: id('f1', 2),
  version: id('f2', 3),
  passing: id('f3', 2),
  failing: id('f3', 3),
  error: id('f3', 4),
} as const;

/** What a seeded case produces when the mock runs it. */
export interface MockCaseOutcome {
  passed: boolean;
  diff: string | null;
  error: ScriptErrorShape | null;
  output: unknown;
}

const wrongUnit = {
  ...MOCK_EXPECTED_ORDER,
  lines: { line: MOCK_EXPECTED_ORDER.lines.line.map((l) => ({ ...l, unit: 'EA' })) },
};

export const MOCK_CASE_OUTCOMES: Readonly<Record<string, MockCaseOutcome>> = {
  [MOCK_TEST_IDS.passing]: { passed: true, diff: null, error: null, output: MOCK_EXPECTED_ORDER },
  [MOCK_TEST_IDS.failing]: {
    passed: false,
    diff: [
      '--- expected',
      '+++ actual',
      '@@ lines/line[1]/unit @@',
      '-PCE',
      '+EA',
      '@@ lines/line[2]/unit @@',
      '-PCE',
      '+EA',
    ].join('\n'),
    error: null,
    output: wrongUnit,
  },
  [MOCK_TEST_IDS.error]: {
    passed: false,
    diff: null,
    error: {
      code: 'MAPPING_ERROR',
      message: "Cannot read properties of undefined (reading 'value')",
      file: 'mapping.ts',
      line: 12,
      column: 23,
    },
    output: null,
  },
};

const warning = (
  code: string,
  path: string,
  fieldAddr: string,
  message: string,
): ValidationIssueShape => ({
  code,
  severity: 'warning',
  message,
  recordId: null,
  path,
  fieldAddr,
  line: null,
  byteOffset: null,
});

/** Usage warnings by mapping id (section 14); every other mapping has none. */
export const MOCK_USAGE_WARNINGS: Readonly<Record<string, readonly ValidationIssueShape[]>> = {
  [MOCK_TEST_IDS.mapping]: [
    warning(
      'USAGE_REQUIRED_NOT_SET',
      'header/currency',
      'currency',
      'The output field is marked usage: required, and the mapping never sets it',
    ),
    warning(
      'USAGE_NOT_USED_READ',
      'SG2/NAD[3035=SU]/C082.1131',
      'C082.1131',
      'The input field is marked not-used, and the mapping reads it',
    ),
  ],
};
