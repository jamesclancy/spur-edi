// WP-112 invalid mutations (section 17 Property, REQ-GRM-004): generated valid trees with a field
// made too long, or a mandatory record removed, produce issues carrying every REQ-GRM-004 field.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { treeFromGrammar } from '../../../test-fixtures/src/arbitraries/index.ts';
import { type Issue, type Node, parseDocument, serializeDocument } from '../../src/index.ts';
import { edifactRecords, fillEdifactCounts, fillX12Counts, x12Records } from './envelopes.ts';
import {
  asNode,
  codeLists,
  missingIssueFields,
  options,
  propertyParams,
  propertyTimeout,
  registry,
  sampleGrammar,
} from './helpers.ts';

const params = propertyParams();

interface Mutations {
  readonly editype: string;
  /** A simple text field with a `max`: record id, field id, max. */
  readonly tooLong: readonly [string, string, number];
  /** A mandatory record that is neither a group trigger nor an envelope segment. */
  readonly mandatory: string;
  readonly fill?: (tree: Node) => Node;
  readonly records?: Parameters<typeof treeFromGrammar>[1] extends infer O
    ? O extends { records?: infer R }
      ? R
      : never
    : never;
}

const MUTATIONS: readonly Mutations[] = [
  { editype: 'csv', tooLong: ['HDR', 'orderNumber', 35], mandatory: 'LIN' },
  {
    editype: 'edifact',
    tooLong: ['BGM', '1004', 35],
    mandatory: 'BGM',
    records: edifactRecords,
    fill: fillEdifactCounts,
  },
  { editype: 'fixed', tooLong: ['LIN', 'item', 12], mandatory: 'HDR' },
  { editype: 'json', tooLong: ['header', 'orderNumber', 35], mandatory: 'header' },
  {
    editype: 'x12',
    tooLong: ['ZHD', 'ZHD01', 22],
    mandatory: 'ZHD',
    records: x12Records,
    fill: fillX12Counts,
  },
  { editype: 'xml', tooLong: ['acme:Line', 'acme:Item', 35], mandatory: 'acme:Header' },
];

function* records(node: Node): Generator<Node> {
  for (const child of node.c ?? []) {
    if (child.c === undefined) yield child;
    else yield* records(child);
  }
}

function withoutRecord(node: Node, rec: string): Node {
  if (node.c === undefined) return node;
  return { ...node, c: node.c.filter((c) => c.rec !== rec).map((c) => withoutRecord(c, rec)) };
}

const ALL_FIELDS = ['code', 'severity', 'message', 'recordId', 'nodePath'] as const;

function expectFields(issue: Issue | undefined, extra: readonly (keyof Issue)[]): void {
  expect(issue, 'expected issue').toBeDefined();
  for (const key of [...ALL_FIELDS, ...extra]) {
    expect(issue?.[key], `REQ-GRM-004 ${String(key)}`).not.toBeUndefined();
  }
  expect(missingIssueFields(issue as Issue)).toEqual([]);
}

describe('WP-112 invalid mutations carry every REQ-GRM-004 field', () => {
  for (const m of MUTATIONS) {
    const grammar = sampleGrammar(m.editype);
    const trees = treeFromGrammar(grammar, {
      codeLists,
      ...(m.records === undefined ? {} : { records: m.records }),
      ...(m.editype === 'fixed' ? { edgeSpaces: false, signed: false } : {}),
    }).map((t) => (m.fill ?? ((x: Node) => x))(asNode(t)));
    const [recordId, field, max] = m.tooLong;

    it(
      `REQ-GRM-004 ${m.editype}: a field longer than its max is FIELD_INVALID with record, path, field and source location`,
      async () => {
        await fc.assert(
          fc.property(trees, fc.nat(), (tree, pick) => {
            const targets = [...records(tree)].filter((n) => n.rec === recordId);
            const target = targets[pick % targets.length] as Node;
            target.f[field] = 'W'.repeat(max + 1);
            const written = serializeDocument(tree, grammar, options);
            // The validator reports `max`; the fixed-width writer reports a value wider than its
            // column. Either way the output tree problem is SERIALIZE_INVALID on that field.
            const out = written.issues.find(
              (i) => i.field === field && i.code === 'SERIALIZE_INVALID',
            );
            expectFields(out, ['field']);
            for (const other of written.issues) expect(missingIssueFields(other)).toEqual([]);
            // Fixed-width columns cannot hold the longer value, so only output trees are checked.
            if (m.editype === 'fixed') return;
            const parsed = parseDocument(written.bytes, grammar, options);
            const issue = parsed.issues.find((i) => i.kind === 'field.tooLong');
            expect(issue?.code).toBe('FIELD_INVALID');
            expect(issue?.field).toBe(field);
            expectFields(issue, ['field', 'segment', 'offset']);
            for (const other of parsed.issues) expect(missingIssueFields(other)).toEqual([]);
          }),
          params,
        );
      },
      propertyTimeout(),
    );

    it(
      `REQ-GRM-004 ${m.editype}: a missing mandatory record is PARSE_STRUCTURE with record id and node path`,
      async () => {
        await fc.assert(
          fc.property(trees, (tree) => {
            const mutated = (m.fill ?? ((x: Node) => x))(withoutRecord(tree, m.mandatory));
            const bytes = registry.get(m.editype).write(mutated, grammar).bytes;
            const parsed = parseDocument(bytes, grammar, options);
            const issue = parsed.issues.find(
              (i) => i.kind === 'record.missing' && i.recordId === m.mandatory,
            );
            expect(issue?.code).toBe('PARSE_STRUCTURE');
            expectFields(issue, []);
            for (const other of parsed.issues) expect(missingIssueFields(other)).toEqual([]);
          }),
          params,
        );
      },
      propertyTimeout(),
    );
  }
});
