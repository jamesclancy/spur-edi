// WP-112 property suite for schemaless JSON (Q-035): any JSON document parses into a tree that
// writes back as a deep-equal document, and the written form is canonical (byte-equal on a
// second round trip, REQ-GRM-006).
import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { parseJsonSchemaless, treeEquals, writeJsonSchemaless } from '../../src/index.ts';
import { errors, missingIssueFields, propertyParams, propertyTimeout } from './helpers.ts';

const params = propertyParams();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

it(
  `REQ-GRM-006 AC2 schemaless JSON: parse, write, parse and write again round-trips ${params.numRuns} generated documents`,
  async () => {
    await fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 4 }), (value) => {
        const input = encoder.encode(JSON.stringify(value));
        const parsed = parseJsonSchemaless(input);
        expect(errors(parsed.issues)).toEqual([]);
        for (const issue of parsed.issues) expect(missingIssueFields(issue)).toEqual([]);
        const first = writeJsonSchemaless(parsed.tree).bytes;
        expect(JSON.parse(decoder.decode(first))).toEqual(JSON.parse(JSON.stringify(value)));
        const again = parseJsonSchemaless(first);
        expect(again.issues).toEqual([]);
        expect(treeEquals(again.tree, parsed.tree)).toBe(true);
        const second = writeJsonSchemaless(again.tree).bytes;
        expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);
      }),
      params,
    );
  },
  propertyTimeout(),
);
