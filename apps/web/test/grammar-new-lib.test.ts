import { grammarSource, loadGrammar, validateGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import type { Editype } from '../src/gql/graphql';
import {
  blankGrammar,
  copyGrammar,
  importTemplate,
  splitSaveErrors,
} from '../src/lib/grammars/new-grammar';
import { EDITYPES } from '../src/lib/routing-forms';

// WP-825 library: the draft bodies of the "New grammar" action (REQ-WEB-011, REQ-GRM-020).

const unit = {
  templateVersion: 1,
  transactionSet: 'ZZ5',
  messageType: 'ZZ_DEMO_UNIT',
  version: 1,
  x12Version: '00501',
  structure: [{ segment: 'ZAA', min: 1, max: 1 }],
  segments: { ZAA: { elements: [{ id: 'ZAA01', type: 'AN', max: 10 }] } },
};

describe('WP-825 new grammar library', () => {
  for (const editype of EDITYPES) {
    it(`AC1 REQ-WEB-011 a blank ${editype} grammar validates and compiles`, () => {
      const body = blankGrammar(editype, 'NEW_TYPE');
      expect(() => validateGrammar(body)).not.toThrow();
      const kind = editype.toLowerCase() as Lowercase<Editype>;
      const source = grammarSource([body as unknown as Parameters<typeof grammarSource>[0][0]]);
      expect(() => loadGrammar(`${kind}/NEW_TYPE@1`, source)).not.toThrow();
    });
  }

  it('REQ-WEB-011 a copy renames the body and keeps an overlay base', () => {
    const source = {
      editype: 'EDIFACT' as const,
      messageType: 'A',
      shared: false,
      body: { grammar: 1, messageType: 'A', title: 'T' },
      extends: { id: 'base-1' },
    };
    expect(copyGrammar(source, 'B')).toEqual({
      body: { grammar: 1, messageType: 'B', title: 'T' },
      extendsId: 'base-1',
    });
    expect(copyGrammar({ ...source, extends: null, body: null }, 'B')).toEqual({
      body: { messageType: 'B' },
    });
  });

  it('REQ-GRM-020 imports a template with a byte order mark', () => {
    const result = importTemplate(`\ufeff${JSON.stringify(unit)}`);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.grammar.messageType).toBe('ZZ_DEMO_UNIT');
  });

  it('AC3 REQ-GRM-020 lists template problems with the line of each field', () => {
    const text = JSON.stringify({ ...unit, x12Version: 'nope', extra: 1 }, null, 2);
    const result = importTemplate(text);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const lines = text.split('\n');
    for (const p of result.problems) {
      const key = p.field.split('/').at(-1) ?? '';
      expect(lines[p.row - 1]).toContain(`"${key}"`);
    }
    expect(result.problems.map((p) => p.field).sort()).toEqual(['/extra', '/x12Version']);
  });

  it('AC3 REQ-GRM-020 an empty file is not valid JSON at row 1', () => {
    const result = importTemplate('');
    expect(result).toMatchObject({ ok: false, problems: [{ row: 1, field: '' }] });
  });

  it('REQ-WEB-011 splits message type errors from the rest', () => {
    const a = { field: ['input', 'body', 'messageType'], code: 'X', message: 'a' };
    const b = { field: null, code: 'Y', message: 'b' };
    expect(splitSaveErrors([a, b])).toEqual({ messageType: [a], other: [b] });
  });
});
