import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/csv.ts';
import { csvEntries } from '../src/sources/code-lists.ts';

describe('REQ-CL-001 code list CSV reader', () => {
  it('REQ-CL-001 reads quoted fields, doubled quotes, CRLF and a BOM, and skips blank lines', () => {
    const result = parseCsv(
      '\uFEFFkey,name\r\n"A","say ""hi"", twice"\r\n\r\nB,"two\nlines"\nC,\n',
    );
    expect(result).toEqual({
      ok: true,
      rows: [
        { line: 1, cells: ['key', 'name'] },
        { line: 2, cells: ['A', 'say "hi", twice'] },
        { line: 4, cells: ['B', 'two\nlines'] },
        { line: 6, cells: ['C', ''] },
      ],
    });
  });

  it('REQ-CL-001 an unclosed quote and stray quotes name their line', () => {
    expect(parseCsv('key\n"open')).toEqual({
      ok: false,
      line: 2,
      message: 'A quoted field is not closed',
    });
    expect(parseCsv('key\nA"B\n')).toMatchObject({ ok: false, line: 2 });
    expect(parseCsv('key\n"A"B\n')).toMatchObject({ ok: false, line: 2 });
  });

  it('REQ-CL-001 maps value columns by header name, in any order', () => {
    expect(csvEntries('code,b,a\nK,2,1\n', ['a', 'b'])).toEqual({
      entries: [{ key: 'K', values: { a: '1', b: '2' } }],
    });
  });

  it('REQ-CL-001 refuses a header without every column, and rows by line', () => {
    expect(csvEntries('code,a\n', ['a', 'b'])).toMatchObject({
      errors: [{ field: ['uploadKey'], message: expect.stringContaining('Line 1') }],
    });
    expect(csvEntries('', ['a'])).toMatchObject({
      errors: [{ message: expect.stringContaining('Line 1') }],
    });
    const bad = csvEntries('code,a\nK,1\n,2\nK,3\nL\n', ['a']);
    expect(bad).toEqual({
      errors: [
        expect.objectContaining({ message: 'Line 3: the key is empty' }),
        expect.objectContaining({ message: 'Line 4: key "K" repeats line 2' }),
        expect.objectContaining({ message: 'Line 5: expected 2 fields, found 1' }),
      ],
    });
  });

  it('REQ-CL-001 reports at most 100 row errors and counts the rest', () => {
    const text = `code,a\n${Array.from({ length: 105 }, () => ',x').join('\n')}\n`;
    const result = csvEntries(text, ['a']);
    expect('errors' in result && result.errors).toHaveLength(101);
    expect('errors' in result && result.errors.at(-1)?.message).toBe('5 more rows have errors');
  });
});
