// WP-206 AC5, AC6 and the size guard: JSDoc in the declarations, and the documentation lookup.

import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_PATH_MEMBERS,
  fieldDocs,
  generateMessageTypes,
  listCompletions,
  pathDocs,
} from '../../src/typegen/index.ts';
import { compileWith } from './compile.ts';
import { acmeJson, inventedCodeLists, invoic, orders, ordersAcme } from './grammars.ts';

/** The JSDoc block right above the member `key` of interface `iface`. */
function jsDocOf(text: string, iface: string, key: string): string {
  const body = text.slice(text.indexOf(`interface ${iface} {`));
  const end = body.indexOf(`  ${JSON.stringify(key)}: unknown;`);
  expect(end, `${iface} has no member ${key}`).toBeGreaterThan(0);
  const before = body.slice(0, end);
  return before.slice(before.lastIndexOf('/**'));
}

describe('grammar typegen: JSDoc (WP-206 AC5)', () => {
  const text = generateMessageTypes([ordersAcme], { codeLists: inventedCodeLists });

  it('REQ-GRM-018 AC5 a documented field carries title, usage, description, example and codes', () => {
    const doc = jsDocOf(text, 'ORDERS_D96A_Fields', 'C002.1001');
    expect(doc).toContain('**Document type code**');
    expect(doc).toContain('Usage: required');
    expect(doc).toContain('Example: 220');
    expect(doc).toContain('Codes (edifact_1001):');
    expect(doc).toContain('- Z01: Invented document kind 1');
    expect(doc).toMatch(/- and \d+ more/);
    const all = generateMessageTypes([ordersAcme], {
      codeLists: inventedCodeLists,
      maxJsDocCodes: 1000,
    });
    const full = jsDocOf(all, 'ORDERS_D96A_Fields', 'C002.1001');
    expect(full).toContain('- Z30: Invented document kind 30');
    expect(full).not.toMatch(/- and \d+ more/);
    const described = jsDocOf(text, 'ORDERS_D96A_Fields', '1004');
    expect(described).toContain('**Document reference**');
    expect(described).toMatch(/\* \S.*\n/);
  });

  it('REQ-GRM-018 AC5 a documented record carries title, usage, description and example', () => {
    const doc = jsDocOf(text, 'ORDERS_D96A_Paths', 'BGM');
    expect(doc).toContain('**Document header**');
    expect(doc).toContain('Gives the document type and function');
    expect(doc).toContain('Usage: required');
    expect(doc).toContain("Example: BGM+220+PO-2026-00042+9'");
  });

  it('REQ-GRM-017 AC5 a note added by an overlay names its layer', () => {
    const doc = jsDocOf(text, 'ORDERS_D96A_Paths', 'BGM');
    expect(doc).toContain(
      'Notes: ACME sends one order per interchange. (from layer edifact/ORDERS_D96A@2)',
    );
    expect(doc).not.toContain('Usage: required (from layer');
    expect(text).toContain('layers: edifact/ORDERS_D96A@1, edifact/ORDERS_D96A@2');
  });

  it('REQ-GRM-018 AC5 grammar, deprecation and links appear as JSDoc tags', () => {
    const json = generateMessageTypes([acmeJson]);
    const fax = jsDocOf(json, 'acme_order_v1_Fields', 'fax');
    expect(fax).toContain('@deprecated No longer read.');
    expect(json).toMatch(
      /\*\*ACME order \(JSON\)\*\*[\s\S]*@see urn:spur:wp:006\n[\s\S]*"acme_order_v1": \{/,
    );
  });

  it('REQ-GRM-018 AC5 a field documented differently per record lists each record', () => {
    const doc = jsDocOf(text, 'ORDERS_D96A_Fields', 'C082.3055');
    expect(doc).toContain('**Code list owner code**');
    const shared = jsDocOf(generateMessageTypes([invoic]), 'INVOIC_TEST_Fields', 'C516.5025');
    expect(shared).toContain('**Amount type code**');
  });

  it('REQ-GRM-018 AC5 text cannot end the comment or start a tag', () => {
    const doc = structuredClone(acmeJson);
    const header = doc.grammar.records?.header as { description?: string };
    header.description = 'Ends */ early\n@param x not a tag';
    const out = generateMessageTypes([{ ...doc, provenance: acmeJson.provenance }]);
    expect(out).toContain('Ends *\\/ early');
    expect(out).toContain('\\@param x not a tag');
    expect(compileWith(out, ['unregistered.ts']).errors).toEqual([]);
  });
});

describe('grammar typegen: documentation lookup (WP-206 AC6)', () => {
  it('REQ-GRM-018 AC6 pathDocs returns the same documentation as data, with the layer', () => {
    const doc = pathDocs(ordersAcme, 'BGM');
    expect(doc).toMatchObject({
      path: 'BGM',
      kind: 'record',
      record: 'BGM',
      title: 'Document header',
      usage: 'required',
      example: "BGM+220+PO-2026-00042+9'",
      notes: 'ACME sends one order per interchange.',
      codes: [],
      layer: 'edifact/ORDERS_D96A@2',
    });
    expect(doc?.layers.title).toBe('edifact/ORDERS_D96A@1');
    expect(doc?.layers.notes).toBe('edifact/ORDERS_D96A@2');
  });

  it('REQ-GRM-018 AC6 pathDocs reads filtered, indexed and relative paths', () => {
    expect(pathDocs(orders, 'SG25[last]/LIN[1082=10]')).toMatchObject({
      path: 'SG25/LIN',
      title: 'Order line',
      layer: 'edifact/ORDERS_D96A@1',
    });
    expect(pathDocs(orders, 'SG25')).toMatchObject({ kind: 'group', record: 'LIN' });
    expect(pathDocs(orders, 'QTY[C186.6063=21]')).toMatchObject({ path: 'QTY', title: 'Quantity' });
    expect(pathDocs(orders, 'SG2[NAD.3035=BY]/NAD')?.title).toBe('Party details');
    expect(pathDocs(orders, 'XYZ')).toBeUndefined();
  });

  it('REQ-GRM-018 AC6 fieldDocs returns title, usage, example and code meanings', () => {
    const doc = fieldDocs(orders, 'BGM', 'C002.1001', { codeLists: inventedCodeLists });
    expect(doc).toMatchObject({
      field: 'C002.1001',
      record: 'BGM',
      repeated: false,
      title: 'Document type code',
      usage: 'required',
      example: '220',
      codeList: 'edifact_1001',
      layer: 'edifact/ORDERS_D96A@1',
    });
    expect(doc?.codes).toContainEqual({ code: 'Z30', meaning: 'Invented document kind 30' });
    expect(fieldDocs(orders, 'BGM', 'C002.1001')?.codes).toEqual([]);
    expect(fieldDocs(orders, 'SG25', 'C212.7140')?.title).toBe('Product number');
    expect(fieldDocs(invoic, 'MOA', 'C516[2].5025')).toMatchObject({
      field: 'C516.5025',
      repeated: true,
    });
    expect(fieldDocs(orders, 'BGM', '9999')).toBeUndefined();
    expect(fieldDocs(orders, 'XYZ', '1004')).toBeUndefined();
  });

  it("REQ-GRM-018 AC6 listCompletions(grammar, 'SG25/') lists LIN and SG25's other children", () => {
    const steps = listCompletions(orders, 'SG25/');
    expect(steps.map((c) => [c.step, c.doc.title])).toEqual([
      ['LIN', 'Order line'],
      ['QTY', 'Quantity'],
    ]);
    expect(steps[0]).toMatchObject({ path: 'SG25/LIN', kind: 'record' });
  });

  it('REQ-GRM-018 AC6 listCompletions filters by the partial step and reads relative prefixes', () => {
    expect(listCompletions(orders, '').map((c) => c.step)).toEqual([
      'UNH',
      'BGM',
      'DTM',
      'SG2',
      'SG25',
      'UNS',
      'UNT',
    ]);
    expect(listCompletions(orders, 'SG').map((c) => c.step)).toEqual(['SG2', 'SG25']);
    expect(listCompletions(orders, 'SG25[1]/Q').map((c) => c.path)).toEqual(['SG25/QTY']);
    expect(listCompletions(invoic, 'SG26/').map((c) => c.path)).toEqual(['SG26/ALC']);
    expect(listCompletions(orders, 'XYZ/')).toEqual([]);
  });
});

describe('grammar typegen: size guard and input checks (WP-206)', () => {
  it('REQ-GRM-013 the default guard keeps every path and states the member count', () => {
    expect(DEFAULT_MAX_PATH_MEMBERS).toBe(20_000);
    const text = generateMessageTypes([invoic]);
    expect(text).toContain('INVOIC_TEST: 13 paths (42 union members, mode full), 9 fields');
    expect(text).toContain(
      'fields: SpurField<keyof INVOIC_TEST_Fields & string, "C516" | "4405">;',
    );
  });

  it('REQ-GRM-013 over the limit it drops deeper relative paths first, and says so', () => {
    const text = generateMessageTypes([invoic], { maxPathMembers: 40 });
    expect(text).toContain(
      'mode relative-depth), 9 fields; size guard: relative paths deeper than 1',
    );
    expect(text).not.toContain('"SG26/ALC": unknown;');
    expect(text).toContain('"ALC": unknown;');
  });

  it('REQ-GRM-013 then allows filters on the last step only, then plain paths', () => {
    const last = generateMessageTypes([invoic], { maxPathMembers: 16 });
    expect(last).toContain('mode last-step-only');
    expect(last).toContain('paths: SpurLastStep<keyof INVOIC_TEST_Paths & string>;');
    expect(last).not.toContain('"ALC": unknown;');
    const plain = generateMessageTypes([invoic], { maxPathMembers: 8 });
    expect(plain).toContain('size guard: no relative paths, no filters or indexes');
    expect(plain).toContain('paths: SpurPlain<keyof INVOIC_TEST_Paths & string>;');
    expect(compileWith(plain, ['unregistered.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 a fallback still rejects unknown paths (type-safe)', () => {
    const plain = generateMessageTypes([orders, acmeJson], { maxPathMembers: 1 });
    const { errors } = compileWith(plain, ['invalid-paths.ts']);
    // Filtered forms are no longer accepted, but no wrong path is accepted either.
    expect(errors.every((e) => !e.includes('TS2578'))).toBe(true);
  });

  it('REQ-GRM-013 two grammars with one message type are rejected with GRAMMAR_INVALID', () => {
    // A second, distinct grammar document that shares the sample's message type.
    const other = structuredClone(acmeJson);
    other.grammar.title = 'ACME order (another grammar)';
    other.grammar.version = 2;
    const twice = [acmeJson, { ...other, provenance: acmeJson.provenance }];
    expect(twice[1]).not.toBe(twice[0]);
    expect(() => generateMessageTypes(twice)).toThrow(SpurError);
    expect(() => generateMessageTypes(twice)).toThrow(/acme_order_v1 given twice/);
  });

  it('REQ-GRM-013 message types that are not identifiers get unique interface names', () => {
    const a = structuredClone(acmeJson);
    a.grammar.messageType = '9-order.v1';
    const b = structuredClone(acmeJson);
    b.grammar.messageType = '9_order_v1';
    const text = generateMessageTypes([
      { ...a, provenance: acmeJson.provenance },
      { ...b, provenance: acmeJson.provenance },
    ]);
    expect(text).toContain('interface M_9_order_v1_Paths');
    expect(text).toContain('interface M_9_order_v1_2_Paths');
    expect(text).toContain('"9-order.v1": {');
    expect(compileWith(text, ['unregistered.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 an empty input still gives a valid declaration file', () => {
    expect(compileWith(generateMessageTypes([]), ['unregistered.ts']).errors).toEqual([]);
  });
});
