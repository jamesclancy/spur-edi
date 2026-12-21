import { SpurError } from '@spur/domain';
import { describe, expect, it, vi } from 'vitest';
import {
  type CodecGrammar,
  CodecRegistry,
  type EditypeCodec,
  type Issue,
  type Node,
  parseDocument,
  type RecordToken,
  serializeDocument,
  treeEquals,
} from '../src/index.ts';
import { ordersGrammar } from './grammar.ts';

/** A toy line codec for the editype `x-test`: `ID|key=value|key=value` per line. */
function lineCodec(): EditypeCodec {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  return {
    editype: 'x-test',
    tokenize(input: Uint8Array, grammar: CodecGrammar) {
      expect(grammar.checksum).toMatch(/^[0-9a-f]{64}$/);
      const records: RecordToken[] = [];
      let offset = 0;
      decoder
        .decode(input)
        .split('\n')
        .forEach((line, i) => {
          if (line !== '') {
            const [id = '', ...pairs] = line.split('|');
            const fields = Object.fromEntries(pairs.map((p) => p.split('=') as [string, string]));
            records.push({ id, fields, segment: i + 1, offset });
          }
          offset += encoder.encode(line).length + 1;
        });
      const header: RecordToken = { id: 'HDR', fields: {} };
      const range = { start: 0, end: input.length };
      return {
        records,
        issues: [],
        interchanges: [{ range, header, groups: [], documents: [{ range }] }],
      };
    },
    write(tree: Node) {
      const lines: string[] = [];
      const walk = (node: Node): void => {
        for (const child of node.c ?? []) {
          if (child.c) walk(child);
          else
            lines.push(
              [child.rec, ...Object.entries(child.f).map(([k, v]) => `${k}=${String(v)}`)].join(
                '|',
              ),
            );
        }
      };
      walk(tree);
      return { bytes: encoder.encode(`${lines.join('\n')}\n`), issues: [] };
    },
  };
}

const TEXT = 'UNH|0062=1\nBGM|1004=PO-9\nDTM\nNAD|3035=BY\nLIN|1082=1\nQTY|x=2\nUNS\nUNT\n';

describe('EditypeCodec façade (AC7)', () => {
  const registry = new CodecRegistry().register(lineCodec());

  it('REQ-GRM-014 a fake codec round-trips a document through parse and serialize', () => {
    const grammar = ordersGrammar();
    const input = new TextEncoder().encode(TEXT);
    const parsed = parseDocument(input, grammar, { registry, editype: 'x-test' });
    expect(parsed.issues).toEqual([]);
    expect(parsed.interchanges?.[0]?.documents[0]?.range).toEqual({ start: 0, end: input.length });
    expect(parsed.tree.c?.map((n) => n.rec)).toEqual([
      'UNH',
      'BGM',
      'DTM',
      'SG2',
      'SG25',
      'UNS',
      'UNT',
    ]);
    const written = serializeDocument(parsed.tree, grammar, { registry, editype: 'x-test' });
    expect(new TextDecoder().decode(written.bytes)).toBe(TEXT);
    const again = parseDocument(written.bytes, grammar, { registry, editype: 'x-test' });
    expect(treeEquals(again.tree, parsed.tree)).toBe(true);
  });

  it('REQ-GRM-014 runs the field-validation hook and merges tokenizer and structure issues', () => {
    const hookIssue: Issue = { code: 'FIELD_INVALID', severity: 'warning', message: 'hook' };
    const validateFields = vi.fn(() => [hookIssue]);
    const grammar = ordersGrammar();
    const input = new TextEncoder().encode('BGM\n');
    const parsed = parseDocument(input, grammar, { registry, editype: 'x-test', validateFields });
    expect(parsed.issues.map((i) => i.code)).toContain('PARSE_STRUCTURE');
    expect(parsed.issues.at(-1)).toBe(hookIssue);
    const written = serializeDocument(parsed.tree, grammar, {
      registry,
      editype: 'x-test',
      validateFields,
    });
    expect(written.issues).toEqual([hookIssue]);
    expect(validateFields).toHaveBeenCalledWith(parsed.tree, grammar, {
      mode: 'parse',
      positions: expect.any(WeakMap),
    });
    expect(validateFields).toHaveBeenCalledWith(parsed.tree, grammar, { mode: 'serialize' });
  });

  it('REQ-GRM-014 picks the codec by the grammar editype and omits absent interchanges', () => {
    const plain: EditypeCodec = {
      editype: 'edifact',
      tokenize: () => ({ records: [], issues: [] }),
      write: () => ({ bytes: new Uint8Array(), issues: [] }),
    };
    const own = new CodecRegistry().register(plain);
    const parsed = parseDocument(new Uint8Array(), ordersGrammar(), { registry: own });
    expect(parsed).not.toHaveProperty('interchanges');
    expect(serializeDocument(parsed.tree, ordersGrammar(), { registry: own }).bytes).toHaveLength(
      0,
    );
  });

  it('REQ-GRM-014 a missing codec fails with CONFIG_INVALID', () => {
    expect(registry.has('x-test')).toBe(true);
    expect(registry.has('csv')).toBe(false);
    expect(() => registry.get('csv')).toThrow(SpurError);
    expect(() => registry.get('csv')).toThrow('No codec is registered for editype csv');
  });
});
