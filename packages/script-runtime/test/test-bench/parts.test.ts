import { readFileSync } from 'node:fs';
import { createCodecRegistry, type Node } from '@spur/edi-core';
import { loadGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import { fixtureTracking } from '../../src/test-bench/fixture.ts';
import {
  ctxFixtureSchema,
  DEFAULT_FIXTURE_NOW,
  documentsDiff,
  flattenFields,
  issueLines,
  jsonArrayElements,
  parseCtxFixture,
  parseDocuments,
} from '../../src/test-bench/index.ts';
import {
  ACME,
  ALL_SAMPLE_GRAMMARS,
  bytes,
  ORDERS,
  SAMPLE_GRAMMARS,
  THREE_ORDERS_INPUT,
} from './helpers.ts';

// WP-205: the fixture schema, document splitting and diff format on their own.

describe('WP-205 ctxFixtureSchema', () => {
  it('Q-227 AC5 every field is optional, with the documented defaults', () => {
    expect(ctxFixtureSchema.parse({})).toEqual({
      route: { code: 'TEST' },
      partners: {
        from: { code: 'FROM', name: 'From partner', attributes: {} },
        to: { code: 'TO', name: 'To partner', attributes: {} },
      },
      envelope: { test: false },
      now: DEFAULT_FIXTURE_NOW,
      randomSeed: 'spur-test-bench',
      codeLists: {},
      counters: {},
      state: {},
      expect: { outcome: 'ok' },
    });
    expect(parseCtxFixture(null)).toMatchObject({ ok: true });
  });

  it('Q-016 REQ-CON-003 AC5 unknown keys, wrong types and secret-named keys are rejected with the field path', () => {
    const paths = (value: unknown) => {
      const result = parseCtxFixture(value);
      return result.ok ? [] : result.issues.map((i) => i.path);
    };
    expect(paths({ extra: 1 })).toEqual(['(fixture)']);
    expect(paths({ partners: { from: { code: 'A', nmae: 'x' } } })).toEqual(['partners.from']);
    expect(paths({ now: 'yesterday' })).toEqual(['now']);
    expect(paths({ counters: { po: -1, seq: '01', zero: 0, none: '0', ok: '5' } })).toEqual([
      'counters.po',
      'counters.seq',
      'counters.zero',
      'counters.none',
    ]);
    expect(
      paths({ codeLists: { uom: { columns: ['x12'], entries: { PCE: { x12: 1 } } } } }),
    ).toEqual(['codeLists.uom.entries.PCE.x12']);
    expect(paths({ state: { ns: { password: 'x' } } })).toEqual(['state.ns.password']);
    expect(paths({ expect: { outcome: 'ok', code: 'X' } })).toEqual(['expect.code']);
    expect(paths({ expect: { outcome: 'maybe' } })).toEqual(['expect.outcome']);
    expect(paths({ envelope: { sender: { qualifier: 'ZZ' } } })).toEqual(['envelope.sender.value']);
  });

  it('Q-227 AC5 the fixture tracking store holds start values as the last allocated value, and state', async () => {
    const fixture = ctxFixtureSchema.parse({
      counters: { po: '9007199254740993' },
      state: { ns: { k: [1, 2] } },
    });
    const store = fixtureTracking(fixture);
    // The store holds the last value allocated: next() returns the start value.
    expect(await store.getCounter('t', 'po')).toBe(9007199254740992n);
    expect(await store.getCounter('t', 'other')).toBeNull();
    expect(await store.getState('t', 'ns', 'k')).toEqual({
      namespace: 'ns',
      key: 'k',
      value: [1, 2],
      version: 1,
    });
    expect(await store.getState('t', 'ns', 'toString')).toBeNull();
    expect(await store.getState('t', 'other', 'k')).toBeNull();
    expect(await store.listCounterAllocations('t', 'a')).toEqual([]);
  });
});

describe('WP-205 parseDocuments', () => {
  const registry = createCodecRegistry();
  const orders = loadGrammar(ORDERS, SAMPLE_GRAMMARS).compiled;
  const acme = loadGrammar(ACME, SAMPLE_GRAMMARS).compiled;

  it('Q-227 AC7 an interchange lists its messages in order', () => {
    const parsed = parseDocuments(THREE_ORDERS_INPUT, orders, { registry });
    expect(parsed.issues).toEqual([]);
    expect(parsed.trees.map((t) => t.c?.find((n) => n.rec === 'BGM')?.f['1004'])).toEqual([
      'PO-7001',
      'PO-7002',
      'PO-7003',
    ]);
  });

  it('SPEC-Q-249 AC5 an X12 grammar that models the whole interchange reads it as one document', () => {
    const demo = loadGrammar(
      { editype: 'x12', messageType: 'ZZ_DEMO_ORDER' },
      ALL_SAMPLE_GRAMMARS,
    ).compiled;
    const input = readFileSync(
      new URL('../../../test-fixtures/x12/demo-canonical/input.x12', import.meta.url),
    );
    const parsed = parseDocuments(input, demo, { registry });
    expect(parsed.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(parsed.trees).toHaveLength(1);
    expect(parsed.trees[0]?.c?.map((n) => n.rec)).toEqual(['ISA', 'FUNCTIONAL_GROUP', 'IEA']);
  });

  it('Q-227 AC7 an empty interchange holds no documents', () => {
    const parsed = parseDocuments(bytes("UNB+UNOC:3+A:ZZ+B:ZZ+261221:0930+X'UNZ+0+X'"), orders, {
      registry,
    });
    expect(parsed.trees).toEqual([]);
  });

  it('Q-227 AC7 a JSON array lists its documents; an object is one document', () => {
    const doc =
      '{"header":{"orderNumber":"P\\"]1","orderDate":"2026-12-21"},"lines":[{"item":"X"}]}';
    expect(parseDocuments(bytes(`[${doc},${doc}]`), acme, { registry }).trees).toHaveLength(2);
    expect(parseDocuments(bytes(doc), acme, { registry }).trees).toHaveLength(1);
    expect(parseDocuments(bytes('[]'), acme, { registry }).trees).toEqual([]);
  });

  it('Q-227 AC7 jsonArrayElements finds element ranges and refuses malformed arrays', () => {
    const text = (input: string) =>
      jsonArrayElements(bytes(input))?.map((e) => new TextDecoder().decode(e).trim()) ?? null;
    expect(text(' [ 1 , "a,]" , {"b":[2,3]} ] ')).toEqual(['1', '"a,]"', '{"b":[2,3]}']);
    expect(text('[\n]')).toEqual([]);
    expect(text('{"a":1}')).toBeNull();
    expect(text('[1,]')).toBeNull();
    expect(text('[,1]')).toBeNull();
    expect(text('[1}')).toBeNull();
    expect(text('[1] x')).toBeNull();
    expect(text('[1, 2')).toBeNull();
  });
});

describe('WP-205 structural diff', () => {
  const doc = (tree: Node) => ({ editype: 'json', messageType: 'acme_order_v1', tree });

  it('section-14 AC2 added and removed records, composites, repeats and child order', () => {
    const expected: Node = {
      rec: 'root',
      f: {},
      c: [
        { rec: 'A', f: { x: '1', comp: { a: '1', b: '2' }, rep: ['p', 'q'] } },
        { rec: 'B', f: {} },
        { rec: 'C', f: {} },
      ],
    };
    const actual: Node = {
      rec: 'root',
      f: {},
      c: [
        { rec: 'B', f: {} },
        { rec: 'A', f: { comp: { b: '3', a: '1' }, rep: ['p'], y: '2' } },
        { rec: 'D', f: {}, c: [] },
      ],
    };
    expect(documentsDiff([doc(expected)], [doc(actual)])).toEqual([
      '@@ document 1 A[1] comp.b @@',
      '-2',
      '+3',
      '@@ document 1 A[1] rep[2] @@',
      '-q',
      '+(absent)',
      '@@ document 1 A[1] x @@',
      '-1',
      '+(absent)',
      '@@ document 1 A[1] y @@',
      '-(absent)',
      '+2',
      '@@ document 1 C[1] @@',
      '-C',
      '@@ document 1 D[1] @@',
      '+D',
      '@@ document 1 order @@',
      '-A[1], B[1]',
      '+B[1], A[1]',
    ]);
  });

  it('section-14 AC2 document type and root record differences', () => {
    const tree: Node = { rec: 'acme_order_v1', f: {} };
    expect(
      documentsDiff(
        [doc(tree), doc(tree)],
        [{ ...doc(tree), messageType: 'other' }, doc({ rec: 'x', f: {} })],
      ),
    ).toEqual([
      '@@ document 1 type @@',
      '-json/acme_order_v1',
      '+json/other',
      '@@ document 2 record @@',
      '-acme_order_v1',
      '+x',
    ]);
    expect(documentsDiff([doc(tree)], [])).toEqual([
      '@@ documents @@',
      '-1',
      '+0',
      '@@ document 1 @@',
      '-json/acme_order_v1',
    ]);
    expect(documentsDiff([doc(tree)], [doc({ rec: 'acme_order_v1', f: {}, c: [] })])).toEqual([]);
  });

  it('section-14 field addresses are sorted, whatever the key order', () => {
    expect([...flattenFields({ b: '1', a: { z: '1', y: '2' } }).keys()]).toEqual([
      'a.y',
      'a.z',
      'b',
    ]);
  });

  it('REQ-GRM-004 issue lines carry what the issue knows', () => {
    expect(
      issueLines('input: parse issues', [
        { code: 'PARSE_SYNTAX', severity: 'error', message: 'Bad' },
        {
          code: 'PARSE_STRUCTURE',
          severity: 'error',
          message: 'Out of order',
          nodePath: 'SG25[3]/QTY[1]',
          field: 'C186.6060',
          segment: 12,
          offset: 340,
        },
      ]),
    ).toEqual([
      '@@ input: parse issues @@',
      '!PARSE_SYNTAX error: Bad',
      '!PARSE_STRUCTURE error at SG25[3]/QTY[1] C186.6060 line 12 byte 340: Out of order',
    ]);
  });
});
