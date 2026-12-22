// WP-112 cross-codec conformance (REQ-GRM-014, REQ-CON-004): every codec in the registry
// honours the `EditypeCodec` contract the same way.
import { SpurError } from '@spur/domain';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createCodecRegistry, type EditypeCodec, type Issue, parseDocument } from '../src/index.ts';
import {
  missingIssueFields,
  propertyParams,
  propertyTimeout,
  sampleGrammar,
} from './property/helpers.ts';

const EDITYPES = ['csv', 'edifact', 'fixed', 'json', 'x12', 'xml'] as const;
const registry = createCodecRegistry();
const params = propertyParams();
// Golden inputs through Vite's import.meta.glob, so the test needs no Node I/O (REQ-CON-002).
// The cases used here are ASCII, so their text is their bytes.
const INPUTS = import.meta.glob('../../test-fixtures/*/*/input.*', {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** The input of a golden case. */
function golden(editype: string, name: string): Uint8Array {
  const prefix = `../../test-fixtures/${editype}/${name}/input.`;
  const key = Object.keys(INPUTS).find((k) => k.startsWith(prefix)) as string;
  return new TextEncoder().encode(INPUTS[key]);
}

/** A valid sample document of each editype, from the golden cases. */
const SAMPLES: Record<(typeof EDITYPES)[number], Uint8Array> = {
  csv: golden('csv', 'order-canonical'),
  edifact: golden('edifact', 'orders-default'),
  fixed: golden('fixed', 'order-canonical'),
  json: golden('json', 'order-canonical'),
  x12: golden('x12', 'demo-canonical'),
  xml: golden('xml', 'order-canonical'),
};

// SPEC-Q-216: WP-112 asks for a `PARSE_SYNTAX` issue on input of another editype. EDIFACT, JSON
// and XML report one. Q-216 point 2 (decided 2026-12-22, option (a)) accepts the other codecs'
// codes: X12 reports the missing ISA header as `ENVELOPE_INVALID`, and CSV and fixed-width report
// foreign lines as unknown records (`PARSE_STRUCTURE`). Every codec still reports an error.
const FOREIGN_INPUT_CODES: Record<(typeof EDITYPES)[number], readonly string[]> = {
  csv: ['PARSE_SYNTAX', 'PARSE_STRUCTURE'],
  edifact: ['PARSE_SYNTAX'],
  fixed: ['PARSE_SYNTAX', 'PARSE_STRUCTURE'],
  json: ['PARSE_SYNTAX'],
  x12: ['PARSE_SYNTAX', 'ENVELOPE_INVALID'],
  xml: ['PARSE_SYNTAX'],
};

/** Tokenizes and builds the tree, reading every record, as the parse stage does. */
function parse(codec: EditypeCodec, input: Uint8Array, editype: string): Issue[] {
  return parseDocument(input, sampleGrammar(editype), { registry, editype: codec.editype }).issues;
}

describe('WP-112 codec conformance', () => {
  it('REQ-GRM-014 every codec in the registry declares one of the six v1 editypes with grammars', () => {
    for (const editype of EDITYPES) {
      expect(registry.has(editype)).toBe(true);
      expect(registry.get(editype).editype).toBe(editype);
    }
  });

  const MULTI: readonly [string, string, number][] = [
    ['edifact', 'three-orders', 3],
    ['edifact', 'groups-canonical', 0],
    ['edifact', 'line-breaks', 0],
    ['edifact', 'una-custom-separators', 1],
    ['x12', 'demo-two-groups-three-sets', 3],
    ['x12', 'line-breaks-crlf', 0],
    ['x12', 'separators-pipe-newline-caret', 0],
  ];
  for (const [editype, name, count] of MULTI) {
    it(`REQ-GRM-014 ${editype}/${name}: document byte ranges slice the input exactly`, () => {
      const input = golden(editype, name);
      const grammar = sampleGrammar(editype);
      const tokens = registry.get(editype).tokenize(input, grammar);
      for (const _ of tokens.records); // reading the records completes the tokenizer's work
      const documents = (tokens.interchanges ?? []).flatMap((ic) => {
        expect(ic.range.start).toBeGreaterThanOrEqual(0);
        expect(ic.range.end).toBeLessThanOrEqual(input.length);
        for (const doc of ic.documents) {
          expect(doc.range.start).toBeGreaterThanOrEqual(ic.range.start);
          expect(doc.range.end).toBeLessThanOrEqual(ic.range.end);
        }
        return ic.documents;
      });
      expect(documents.length).toBeGreaterThan(0);
      if (count > 0) expect(documents).toHaveLength(count);
      const start = grammar.grammar.envelope?.documentStart as string;
      const end = grammar.grammar.envelope?.documentEnd as string;
      let previous = 0;
      for (const doc of documents) {
        expect(doc.range.start).toBeGreaterThanOrEqual(previous);
        previous = doc.range.end;
        const text = Buffer.from(input.subarray(doc.range.start, doc.range.end)).toString('latin1');
        expect(text.startsWith(start), `${name} document starts with ${start}`).toBe(true);
        const terminator = text.at(-1) as string;
        const last = text
          .slice(0, -1)
          .split(terminator)
          .at(-1)
          ?.replace(/^[\r\n]+/, '');
        expect(last?.startsWith(end), `${name} document ends with ${end}`).toBe(true);
      }
    });
  }

  it('REQ-GRM-014 codecs without an envelope report no interchanges', () => {
    for (const editype of ['csv', 'fixed', 'json', 'xml'] as const) {
      const tokens = registry.get(editype).tokenize(SAMPLES[editype], sampleGrammar(editype));
      expect(tokens.interchanges ?? []).toEqual([]);
    }
  });

  for (const editype of EDITYPES) {
    const codec = registry.get(editype);
    it(`REQ-GRM-014 ${editype} rejects input of every other editype with a syntax issue, not a throw`, () => {
      for (const other of EDITYPES.filter((e) => e !== editype)) {
        const issues = parse(codec, SAMPLES[other], editype);
        const codes = issues.filter((i) => i.severity === 'error').map((i) => i.code);
        expect(
          codes.some((code) => FOREIGN_INPUT_CODES[editype].includes(code)),
          `${other} input gives ${codes.join(', ')}`,
        ).toBe(true);
        for (const issue of issues) expect(missingIssueFields(issue)).toEqual([]);
      }
    });

    it(
      `REQ-CON-004 REQ-GRM-014 ${editype} turns fuzzed bytes into issues or a tree, never a non-SpurError throw`,
      async () => {
        const sample = SAMPLES[editype];
        const bytes = fc.oneof(
          fc.uint8Array({ maxLength: 512 }),
          // Mutations of a valid document reach deeper into the codec than random bytes.
          fc
            .tuple(fc.nat(sample.length), fc.nat(sample.length), fc.uint8Array({ maxLength: 8 }))
            .map(([at, cut, insert]) => {
              const start = Math.min(at, cut);
              return Buffer.concat([
                sample.subarray(0, start),
                insert,
                sample.subarray(Math.max(at, cut)),
              ]);
            }),
        );
        await fc.assert(
          fc.property(bytes, (input) => {
            let issues: Issue[];
            try {
              issues = parse(codec, input, editype);
            } catch (e) {
              expect(e).toBeInstanceOf(SpurError);
              return;
            }
            // AC6: every issue of a fuzzed parse carries the REQ-GRM-004 fields.
            for (const issue of issues)
              expect(missingIssueFields(issue), issue.message).toEqual([]);
          }),
          params,
        );
      },
      propertyTimeout(),
    );
  }
});
