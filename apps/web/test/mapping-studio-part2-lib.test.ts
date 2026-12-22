// WP-528 pure studio logic: grammar names and titles on tree nodes (AC6), the side-by-side history
// diff (AC2), and the test-case fixture check and uploads (AC3).
import { describe, expect, it, vi } from 'vitest';
import { sideBySide } from '../src/lib/mappings/diff';
import type { StudioGrammars } from '../src/lib/mappings/docs';
import { type CandidateGrammar, resolveSide } from '../src/lib/mappings/grammars';
import { parseCtxFixture, saveTestCase } from '../src/lib/mappings/test-cases';
import { buildDataTree, type DataNode } from '../src/lib/mappings/tree';
import { jsonOrderGrammar, packGrammar } from './fixtures/grammars';

const side = (layer: unknown) => {
  const r = resolveSide(layer as CandidateGrammar);
  if (!r.ok) throw new Error(r.message);
  return r.side;
};
const grammars: StudioGrammars = { from: side(packGrammar), to: side(jsonOrderGrammar) };

/** The first node, depth first, whose label is `label`. */
function find(nodes: readonly DataNode[], label: string): DataNode | undefined {
  for (const n of nodes) {
    if (n.label === label) return n;
    const hit = find(n.children, label);
    if (hit) return hit;
  }
  return undefined;
}

const EXPECTED = {
  header: { orderNumber: 'PO-1001', buyer: '5412345000013' },
  lines: { line: [{ lineNumber: 1, item: '5410000000017', quantity: '12' }] },
};

const INPUT_TREE = {
  rec: 'UNH',
  f: { '0062': '1' },
  c: [
    { rec: 'BGM', f: { '1004': 'PO-1001' } },
    {
      rec: 'SG25',
      f: {},
      c: [{ rec: 'LIN', f: { '1082': '1', C212: { '7140': '5410000000017', '7143': 'EN' } } }],
    },
    { rec: 'UNS', f: { '0081': 'S' } },
  ],
};

describe('WP-528 trees (AC6)', () => {
  it('REQ-GRM-015 output tree nodes carry grammar titles and documentation', () => {
    const tree = buildDataTree(EXPECTED, grammars.to);
    expect(tree.truncated).toBe(false);
    const header = find(tree.nodes, 'header');
    expect(header?.title).toBe('Order header');
    expect(header?.hint?.heading).toBe('header');
    const number = find(tree.nodes, 'orderNumber');
    expect(number).toMatchObject({ value: 'PO-1001', title: 'Order number' });
    expect(number?.hint?.doc.usage).toBe('required');
    expect(find(tree.nodes, 'line[1]')?.hint?.heading).toBe('lines/line');
    expect(find(tree.nodes, 'item')?.title).toBeTruthy();
  });

  it('REQ-GRM-016 section 9 input nodes resolve paths, fields and composites', () => {
    const tree = buildDataTree(INPUT_TREE, grammars.from);
    const lin = find(tree.nodes, 'LIN');
    expect(lin?.hint?.heading).toBe('SG25/LIN');
    expect(lin?.title).toBe('Order line');
    expect(lin?.hint?.doc.example).toBe("LIN+1++4000862141404:EN'");
    expect(find(tree.nodes, '1082')).toMatchObject({ value: '1', title: 'Order line position' });
    expect(find(tree.nodes, 'C212.7140')).toMatchObject({
      value: '5410000000017',
      title: 'Product number',
    });
  });

  it('REQ-GRM-015 a tree without a grammar still shows its nodes, without hints', () => {
    const tree = buildDataTree([EXPECTED, EXPECTED], undefined);
    expect(tree.nodes.map((n) => n.label)).toEqual(['document 1', 'document 2']);
    expect(find(tree.nodes, 'orderNumber')?.hint).toBeUndefined();
  });
});

describe('WP-528 history diff (AC2)', () => {
  it('REQ-SCR-010 the side-by-side diff pairs changed lines and numbers both sides', () => {
    const rows = sideBySide('a\nb\nc', 'a\nB\nc\nd');
    expect(rows.map((r) => r.op)).toEqual(['same', 'changed', 'same', 'added']);
    expect(rows[1]).toMatchObject({ left: { no: 2, text: 'b' }, right: { no: 2, text: 'B' } });
    expect(rows[3]).toMatchObject({ left: null, right: { no: 4, text: 'd' } });
  });
});

describe('WP-528 test cases (AC3)', () => {
  it('REQ-API-005 invalid fixture JSON is refused', () => {
    expect(parseCtxFixture('{"partner": ').ok).toBe(false);
    expect(parseCtxFixture('[1, 2]')).toEqual({
      ok: false,
      message: 'The context fixture must be a JSON object.',
    });
    expect(parseCtxFixture('  ')).toEqual({ ok: true, value: {} });
    expect(parseCtxFixture('{"now": "2026-12-01T00:00:00Z"}')).toEqual({
      ok: true,
      value: { now: '2026-12-01T00:00:00Z' },
    });
  });

  it('REQ-API-005 invalid fixture JSON sends nothing', async () => {
    const deps = { createUpload: vi.fn(), put: vi.fn(), upsert: vi.fn() };
    const file = new File(['UNA'], 'in.edi');
    const out = await saveTestCase(
      { mappingId: 'm', name: 'Case', ctxFixture: '{', input: file, expected: file },
      deps,
    );
    expect(out.ok).toBe(false);
    expect(deps.createUpload).not.toHaveBeenCalled();
    expect(deps.put).not.toHaveBeenCalled();
    expect(deps.upsert).not.toHaveBeenCalled();
  });

  it('REQ-API-005 both files go to presigned URLs and the upsert carries their keys', async () => {
    const puts: string[] = [];
    const deps = {
      createUpload: vi.fn(async (purpose: string, filename: string) => ({
        uploadKey: `key-${purpose}-${filename}`,
        url: `https://upload.invalid/${purpose}`,
        headers: { 'content-type': 'application/octet-stream' },
      })),
      put: vi.fn(async (url: string) => {
        puts.push(url);
        return new Response(null, { status: 200 });
      }),
      upsert: vi.fn(async (input: unknown) => input),
    };
    const out = await saveTestCase(
      {
        mappingId: 'm1',
        name: ' Two lines ',
        ctxFixture: '{"partners": {"from": "GLOBEX"}}',
        input: new File(['UNA'], 'dir/in.edi'),
        expected: new File(['{}'], 'out.json'),
      },
      deps,
    );
    expect(puts).toEqual([
      'https://upload.invalid/MAPPING_TEST_INPUT',
      'https://upload.invalid/MAPPING_TEST_EXPECTED',
    ]);
    expect(deps.upsert).toHaveBeenCalledWith({
      mappingId: 'm1',
      name: 'Two lines',
      ctxFixture: { partners: { from: 'GLOBEX' } },
      inputUploadKey: 'key-MAPPING_TEST_INPUT-in.edi',
      expectedUploadKey: 'key-MAPPING_TEST_EXPECTED-out.json',
    });
    expect(out.ok).toBe(true);
  });

  it('REQ-API-005 an edit without new files keeps the case id and sends no keys', async () => {
    const deps = { createUpload: vi.fn(), put: vi.fn(), upsert: vi.fn(async () => 'ok') };
    await saveTestCase({ id: 'c1', mappingId: 'm1', name: 'Case', ctxFixture: '{}' }, deps);
    expect(deps.createUpload).not.toHaveBeenCalled();
    expect(deps.upsert).toHaveBeenCalledWith({
      id: 'c1',
      mappingId: 'm1',
      name: 'Case',
      ctxFixture: {},
    });
  });
});
