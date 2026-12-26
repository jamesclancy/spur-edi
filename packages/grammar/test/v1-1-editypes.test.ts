// CR-043: the v1.1 editypes idoc, tradacoms, xlsx and template in grammar.v1.json (WP-701 AC1).
import { isSpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { type GrammarDocument, type GrammarIssue, validateGrammar } from '../src/index.ts';

const records: GrammarDocument['records'] = { AAA: { fields: [{ id: '1', type: 'AN', max: 3 }] } };
const structure: GrammarDocument['structure'] = [{ record: 'AAA', min: 1, max: 1 }];

const tradacoms = {
  grammar: 1,
  editype: 'tradacoms',
  messageType: 'ZZTEST_1',
  version: 1,
  syntax: {
    separators: { segment: "'", element: '+', component: ':', release: '?', tag: '=' },
  },
  envelope: { kind: 'tradacoms', documentStart: 'MHD', documentEnd: 'MTR' },
  structure: [
    { record: 'MHD', min: 1, max: 1 },
    { record: 'MTR', min: 1, max: 1 },
  ],
  records: {
    MHD: { fields: [{ id: '1', type: 'N', max: 12 }] },
    MTR: { fields: [{ id: '1', type: 'N', max: 10 }] },
  },
} satisfies GrammarDocument;

const idoc = {
  grammar: 1,
  editype: 'idoc',
  messageType: 'ZZTEST01',
  version: 1,
  syntax: { recordId: { start: 1, length: 10 } },
  envelope: { kind: 'idoc', documentStart: 'EDI_DC40', documentEnd: 'EDI_DC40' },
  structure: [{ record: 'EDI_DC40', min: 1, max: 1 }],
  records: { EDI_DC40: { fields: [{ id: 'TABNAM', type: 'AN', start: 1, length: 10 }] } },
} satisfies GrammarDocument;

const xlsxByName = {
  grammar: 1,
  editype: 'xlsx',
  messageType: 'zz_sheet_v1',
  version: 1,
  syntax: { sheet: 'Orders', header: true, recordIdColumn: 1 },
  structure,
  records,
} satisfies GrammarDocument;

const xlsxByIndex = {
  ...xlsxByName,
  syntax: { sheet: 2, header: false },
} satisfies GrammarDocument;

const template = {
  grammar: 1,
  editype: 'template',
  messageType: 'zz_letter_v1',
  version: 1,
  syntax: { charset: 'UTF-8', template: 'Order {{AAA/1}}\n' },
  structure,
  records,
} satisfies GrammarDocument;

function issuesOf(doc: unknown): GrammarIssue[] {
  try {
    validateGrammar(doc);
  } catch (error) {
    if (!isSpurError(error)) throw error;
    expect(error.code).toBe('GRAMMAR_INVALID');
    return (error.details as { issues: GrammarIssue[] }).issues;
  }
  throw new Error('expected validateGrammar to throw');
}

describe('CR-043 v1.1 editypes in grammar.v1.json', () => {
  it.each(Object.entries({ tradacoms, idoc, xlsxByName, xlsxByIndex, template }))(
    'REQ-GRM-001 CR-043 accepts a %s grammar',
    (_, doc) => {
      expect(validateGrammar(doc)).toEqual(doc);
    },
  );

  it('REQ-GRM-001 CR-043 refuses a sheet index below 1 and an empty sheet name', () => {
    expect(issuesOf({ ...xlsxByName, syntax: { sheet: 0 } })).toContainEqual(
      expect.objectContaining({ path: '/syntax/sheet', keyword: 'minimum' }),
    );
    expect(issuesOf({ ...xlsxByName, syntax: { sheet: '' } })).toContainEqual(
      expect.objectContaining({ path: '/syntax/sheet', keyword: 'minLength' }),
    );
  });

  it('REQ-GRM-001 CR-043 refuses a template text over 64 KiB', () => {
    const syntax = { template: 'x'.repeat(64 * 1024 + 1) };
    expect(issuesOf({ ...template, syntax })).toContainEqual(
      expect.objectContaining({ path: '/syntax/template', keyword: 'maxLength' }),
    );
    expect(validateGrammar({ ...template, syntax: { template: 'x'.repeat(64 * 1024) } })).toEqual(
      expect.objectContaining({ editype: 'template' }),
    );
  });

  it('REQ-GRM-001 CR-043 refuses an envelope on a template grammar', () => {
    const envelope = { kind: 'edifact', documentStart: 'AAA', documentEnd: 'AAA' };
    expect(issuesOf({ ...template, envelope })).toContainEqual(
      expect.objectContaining({ path: '/envelope', keyword: 'false schema' }),
    );
  });

  it('REQ-GRM-002 CR-043 SPEC-Q-790 a template overlay may leave the template text to its base', () => {
    const overlay = {
      grammar: 1,
      editype: 'template',
      messageType: 'zz_letter_v1',
      version: 2,
      extends: { editype: 'template', messageType: 'zz_letter_v1', version: 1 },
      records: { AAA: { notes: 'Only documentation.' } },
    } satisfies GrammarDocument;
    expect(validateGrammar(overlay)).toEqual(overlay);
  });
});
