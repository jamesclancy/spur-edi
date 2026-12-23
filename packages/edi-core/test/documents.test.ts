import type { EffectiveGrammar, StructureNode } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import { jsonArrayRanges, splitsAtDocumentStart } from '../src/index.ts';

const encode = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

describe('how a file holds several documents', () => {
  it('Q-249 a file splits only when documentStart is a top-level record of the structure', () => {
    const grammar = (structure: StructureNode[], documentStart?: string) =>
      ({
        grammar: {
          structure,
          ...(documentStart === undefined ? {} : { envelope: { kind: 'x12', documentStart } }),
        },
      }) as unknown as EffectiveGrammar;
    expect(splitsAtDocumentStart(grammar([{ record: 'ST' }], 'ST'))).toBe(true);
    const nested: StructureNode[] = [
      { record: 'ISA' },
      { group: 'SET', children: [{ record: 'ST' }] },
    ];
    expect(splitsAtDocumentStart(grammar(nested, 'ST'))).toBe(false);
    expect(splitsAtDocumentStart(grammar([{ record: 'ST' }]))).toBe(false);
  });

  it('Q-227 jsonArrayRanges finds element ranges and refuses malformed arrays', () => {
    const text = (input: string) =>
      jsonArrayRanges(encode(input))?.map(({ start, end }) => input.slice(start, end).trim()) ??
      null;
    expect(text(' [ 1 , "a,]\\"" , {"b":[2,3]} ] ')).toEqual(['1', '"a,]\\""', '{"b":[2,3]}']);
    expect(text('\xef\xbb\xbf[1]')).toEqual(['1']);
    expect(text('[\n]')).toEqual([]);
    for (const bad of ['{"a":1}', '[1,]', '[,1]', '[1}', '[1] x', '[1, 2']) {
      expect(text(bad)).toBeNull();
    }
  });
});
