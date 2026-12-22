// Code list fixture for property tests (WP-112): a few codes per list that the sample grammars
// in packages/grammar-packs/samples reference. Values come from the UNECE UN/EDIFACT D.96A code
// lists; the lists are deliberately short, so generated trees stay readable.

/** Code values by code list id, for `treeFromGrammar` and the WP-110 validator. */
export const SAMPLE_CODE_LISTS: Readonly<Record<string, readonly string[]>> = {
  edifact_0081: ['S', 'D'],
  edifact_1001: ['220', '221', '224', '226'],
  edifact_1225: ['1', '5', '7', '9'],
  edifact_1229: ['1', '2', '3'],
  edifact_2005: ['2', '137', '63', '64'],
  edifact_2379: ['102', '203', '718'],
  edifact_3035: ['BY', 'SU', 'DP', 'IV'],
  edifact_3055: ['9', '91', '92'],
  edifact_3227: ['7', '11'],
  edifact_4343: ['AB', 'AC', 'NA'],
  edifact_6063: ['1', '21', '59'],
  edifact_6411: ['PCE', 'KGM', 'MTR'],
  edifact_7143: ['EN', 'IN', 'SA', 'BP'],
};

/** The fixture in the `CodeListSource` shape `codeListLookup` (edi-core) takes. */
export function sampleCodeListSources(
  lists: Readonly<Record<string, readonly string[]>> = SAMPLE_CODE_LISTS,
): { code: string; entries: Record<string, true> }[] {
  return Object.entries(lists).map(([code, values]) => ({
    code,
    entries: Object.fromEntries(values.map((value) => [value, true])),
  }));
}
