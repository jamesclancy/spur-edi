// Splitting, trees, chunks and re-runs of the parse step.
import { readFileSync } from 'node:fs';
import { childId, type JobChunk } from '@spur/domain';
import {
  createEdifactCodec,
  edifactCodec,
  MAX_TREE_NODES,
  type Node,
  parseDocument,
} from '@spur/edi-core';
import type { GrammarDocument } from '@spur/grammar';
import type { Artifact } from '@spur/ports';
import { parseDocuments } from '@spur/script-runtime/test-bench';
import { fixturesRoot } from '@spur/test-fixtures';
import { describe, expect, it, vi } from 'vitest';
import { LEASE_SECONDS, type ProcessStep, planChunks, readCdxIndex } from '../../src/index.ts';
import { registry as stageRegistry } from '../../src/parse/stage.ts';
import { readAll } from '../../src/read-all.ts';
import { COMMIT_STEPS, crashAfter, RUN, TENANT, type World } from '../framework/support.ts';
import {
  ALL_GRAMMARS,
  artifact,
  blobText,
  bytesOf,
  CHANNEL,
  compiled,
  documentsOf,
  grammarRow,
  interchange,
  JSON_ORDER,
  ORDERS,
  ordersMessage,
  parseAsOneChunk,
  parseFile,
  parseWorld,
  processFile,
  receive,
  registry,
  treeOf,
  validateFields,
  X12_SET,
  X12_WHOLE,
} from './support.ts';

const fixture = (path: string): Buffer => readFileSync(`${fixturesRoot()}/${path}`);
const THREE = fixture('edifact/three-orders/input.edi');
const X12_THREE = fixture('x12/demo-two-groups-three-sets/input.x12');
const JSON_ONE = fixture('json/order-canonical/input.json').toString('utf8');

const objects = async (world: World, file: Artifact, chunk = 0): Promise<Buffer> =>
  readAll(await world.adapters.blobs.get(chunkKey(file, chunk)));
const chunkKey = (file: Artifact, chunk: number): string =>
  `t/${TENANT}/proc/2026/12/23/${file.id}/${chunk}.cdx`;

describe('splitting', () => {
  it('REQ-ENG-020 REQ-BLOB-004 AC1 three ORDERS messages give three documents at their exact byte ranges', async () => {
    const world = await parseWorld();
    const { failed, file, documents } = await parseFile(world, THREE);
    expect(failed).toEqual([]);
    expect(file).toMatchObject({ status: 'ok', stage: 'received', editype: 'edifact' });
    const messages = THREE.toString('latin1').match(/UNH.*?UNT\+\d+\+\d+'/g);
    expect(await Promise.all(documents.map((d) => blobText(world, d.blob)))).toEqual(messages);
    expect(documents.map((d) => d.id)).toEqual([0, 1, 2].map((i) => childId(file.id, 'parsed', i)));
    expect(documents.map((d) => d.controlRef)).toEqual(['1', '2', '3']);
    expect(documents[0]).toMatchObject({
      kind: 'document',
      direction: 'in',
      stage: 'parsed',
      status: 'queued',
      editype: 'edifact',
      messageType: 'ORDERS_D96A',
      channelId: CHANNEL,
      test: false,
      parentIds: [file.id],
    });
    expect(world.metrics).toContainEqual(expect.objectContaining({ DocumentsParsed: 3 }));
  });

  it('REQ-ENG-020 Q-249 AC2 a grammar of the whole X12 interchange gives one document, one starting at ST splits', async () => {
    const whole = await parseFile(await parseWorld(), X12_THREE);
    expect(whole.documents).toHaveLength(1);
    expect(whole.documents[0]).toMatchObject({
      messageType: 'ZZ_DEMO_ORDER',
      status: 'queued',
      blob: { offset: 0, length: X12_THREE.length },
    });
    const world = await parseWorld({ grammars: [grammarRow(X12_SET)] });
    const split = await parseFile(world, X12_THREE);
    expect(split.documents.map((d) => [d.status, d.controlRef, d.messageType])).toEqual(
      ['0001', '0002', '0003'].map((ref) => ['queued', ref, 'ZZ_DEMO_SET']),
    );
    expect(await blobText(world, split.documents[2]?.blob)).toMatch(
      /^ST\*ZZ1\*0003~.*SE\*6\*0003~$/,
    );
  });

  it('REQ-BLOB-005 AC3 a stored tree is read with one ranged GET and equals the tree of the same bytes', async () => {
    const world = await parseWorld();
    const { documents } = await parseFile(world, THREE);
    const get = vi.spyOn(world.adapters.blobs, 'get');
    for (const document of documents) {
      get.mockClear();
      const tree = await treeOf(world, document);
      expect(get).toHaveBeenCalledTimes(1);
      const bytes = bytesOf(await blobText(world, document.blob));
      expect(tree).toEqual(parseDocument(bytes, compiled(ORDERS), { registry }).tree);
    }
  });

  it('REQ-GRM-007 Q-218 a document is read with the separators, charset and decimal mark of its interchange', async () => {
    const world = await parseWorld();
    const text = `UNA:+,! '${interchange([ordersMessage('1').replace('QTY+21:1', 'QTY+21:2,5').replace('ITEM', 'CAFÉ!+')])}`;
    const { documents } = await parseFile(world, Buffer.from(text, 'latin1'));
    expect(documents.map((d) => d.status)).toEqual(['queued']);
    const tree = JSON.stringify(await treeOf(world, documents[0] as Artifact));
    expect(tree).toContain('CAFÉ+');
    expect(tree).toContain('"2.5"');
  });

  it.each<[string, Uint8Array, GrammarDocument]>([
    ['EDIFACT messages', THREE, ORDERS],
    ['a whole X12 interchange', X12_THREE, X12_WHOLE],
    ['X12 transaction sets', X12_THREE, X12_SET],
    ['one JSON object', bytesOf(JSON_ONE), JSON_ORDER],
    ['a JSON array', bytesOf(` [${JSON_ONE} ,\n${JSON_ONE}]`), JSON_ORDER],
    ['an empty JSON array', bytesOf('[]'), JSON_ORDER],
    ['CSV', fixture('csv/order-canonical/input.csv'), ALL_GRAMMARS[2] as GrammarDocument],
    ['XML', fixture('xml/order-canonical/input.xml'), ALL_GRAMMARS[4] as GrammarDocument],
  ])(
    'REQ-ENG-020 Q-249 AC11 the test bench and the parse stage split %s the same way',
    async (_name, bytes, grammar) => {
      const world = await parseWorld({
        grammars: [grammarRow(grammar)],
        leg: { editype: grammar.editype, messageType: grammar.messageType },
      });
      const { file, documents } = await parseFile(world, bytes);
      expect(file.status).toBe('ok');
      const bench = parseDocuments(bytes, compiled(grammar), { registry, validateFields });
      const trees: Node[] = await Promise.all(documents.map((d) => treeOf(world, d)));
      expect(trees).toEqual(bench.trees);
      expect(documents.every((d) => d.status === 'queued')).toBe(true);
    },
  );

  it('REQ-GRM-005 Q-218 Q-191 AC5 the node cap counts one document, and fails only that document', async () => {
    // The parse stage's own registry, with an EDIFACT codec capped at `cap` nodes instead of
    // MAX_TREE_NODES: the same cap check and per-document parse, without a 25 MB input.
    const cap = 2_000;
    const capped = createEdifactCodec({ maxNodes: cap });
    const get = stageRegistry.get.bind(stageRegistry);
    const spy = vi
      .spyOn(stageRegistry, 'get')
      .mockImplementation((editype) => (editype === 'edifact' ? capped : get(editype)));
    try {
      const world = await parseWorld();
      // Each line is two records in a group: three nodes.
      const lines = 100;
      const fitting = Array.from({ length: 100 }, (_, i) => ordersMessage(`${i + 1}`, lines));
      expect(fitting.length * lines * 3).toBeGreaterThan(cap);
      const tooLarge = ordersMessage('101', cap);
      const { file, documents } = await parseAsOneChunk(world, interchange([...fitting, tooLarge]));
      expect(file.status).toBe('ok');
      expect(documents.slice(0, 100).every((d) => d.status === 'queued')).toBe(true);
      expect(documents).toHaveLength(101);
      expect(documents[100]).toMatchObject({
        status: 'error',
        error: {
          code: 'PARSE_STRUCTURE',
          message: expect.stringContaining('the rest is not read'),
        },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('REQ-GRM-005 Q-191 the parse stage reads EDIFACT with the default node cap', () => {
    expect(MAX_TREE_NODES).toBe(1_000_000);
    expect(stageRegistry.get('edifact')).toBe(edifactCodec);
  });

  it('REQ-BLOB-004 Q-265 a job of more than 500 documents fails as a whole', async () => {
    const world = await parseWorld({ leg: { messageType: 'acme_order_v1' } });
    const { file, documents } = await parseAsOneChunk(
      world,
      `[${Array(501).fill(JSON_ONE).join(',')}]`,
    );
    expect(file).toMatchObject({ status: 'error', error: { code: 'FILE_TOO_LARGE' } });
    expect(documents).toEqual([]);
  });
});

/** What the receive stage does for a file it cuts (WP-302): one child file artifact per chunk. */
async function cut(world: World, file: Artifact, chunks: JobChunk[]): Promise<string[]> {
  const key = file.blob?.key as string;
  const ids = chunks.map((c) => childId(file.id, 'received', c.index));
  await world.adapters.tracking.writeChildren(
    TENANT,
    file.id,
    chunks.map(({ offset, length }, i) => ({
      id: ids[i] as string,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: RUN,
      blob: { key, offset, length },
    })),
  );
  return ids;
}

describe('chunk jobs', () => {
  const manyMessages = interchange(
    Array.from({ length: 1_200 }, (_, i) => ordersMessage(`${i + 1}`)),
  );

  it('REQ-ENG-008 Q-259 AC6 a chunk job creates only its own documents, under the chunk artifact', async () => {
    const world = await parseWorld();
    const file = await receive(world, manyMessages);
    const chunks = planChunks(bytesOf(manyMessages), 'edifact');
    const ids = await cut(world, file, chunks);
    await processFile(world, ids[1] as string, { chunk: chunks[1] as JobChunk });
    const documents = await documentsOf(world, ids[1] as string);
    expect(documents).toHaveLength(500);
    expect(documents.map((d) => d.controlRef)).toEqual(
      Array.from({ length: 500 }, (_, i) => `${501 + i}`),
    );
    expect(documents[0]?.tree?.key).toBe(chunkKey(file, 1));
    // Each tree and the record that names its grammar (WP-324).
    expect(readCdxIndex(await objects(world, file, 1))).toHaveLength(1000);
    await expect(objects(world, file, 0)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await processFile(world, ids[0] as string, { chunk: chunks[0] as JobChunk });
    await processFile(world, ids[2] as string, { chunk: chunks[2] as JobChunk });
    const all = (await Promise.all(ids.map((id) => documentsOf(world, id)))).flat();
    expect(all.map((d) => d.controlRef)).toEqual(
      Array.from({ length: 1_200 }, (_, i) => `${i + 1}`),
    );
    expect(all[1_199]).toMatchObject({ channelId: CHANNEL, status: 'queued' });
  }, 60_000);

  it('REQ-ENG-008 Q-266 AC8 a good message after 1,200 wrong UNT counts parses in its chunk', async () => {
    const world = await parseWorld();
    const bad = Array.from({ length: 1_200 }, (_, i) =>
      ordersMessage(`${i + 1}`).replace('UNT+9', 'UNT+8'),
    );
    const input = interchange([...bad, ordersMessage('1201')]);
    const file = await receive(world, input);
    const chunks = planChunks(bytesOf(input), 'edifact');
    const ids = await cut(world, file, chunks);
    const last = ids.at(-1) as string;
    await processFile(world, last, { chunk: chunks.at(-1) as JobChunk });
    expect((await artifact(world, last)).status).toBe('ok');
    const documents = await documentsOf(world, last);
    expect(documents).toHaveLength(201);
    expect(documents.at(-1)).toMatchObject({ controlRef: '1201', status: 'queued' });
    expect(documents.slice(0, -1).every((d) => d.error?.code === 'ENVELOPE_INVALID')).toBe(true);
  }, 60_000);

  it('REQ-ENG-008 Q-265 a chunked file whose grammar reads it whole is parsed once, by the first chunk', async () => {
    const world = await parseWorld();
    const file = await receive(world, X12_THREE);
    const at = (n: number): number => X12_THREE.indexOf(`ST*ZZ1*000${n}`);
    const chunks = [1, 2, 3].map((n, index) => ({ index, offset: at(n), length: 90 }));
    const ids = await cut(world, file, chunks);
    for (const [i, id] of ids.entries()) {
      await processFile(world, id, { chunk: { ...(chunks[i] as JobChunk), length: 100 } });
    }
    const found = await Promise.all(ids.map((id) => documentsOf(world, id)));
    expect(found.map((d) => d.length)).toEqual([1, 0, 0]);
    expect(found[0]?.[0]?.blob).toMatchObject({ offset: 0, length: X12_THREE.length });
    expect((await artifact(world, ids[2] as string)).status).toBe('ok');
  });

  it('REQ-ENG-008 Q-259 a chunk job for an artifact without a file fails', async () => {
    const world = await parseWorld();
    const file = await receive(world, THREE);
    await processFile(world, file.id, { chunk: { index: 0, offset: 0, length: 10 } });
    expect((await artifact(world, file.id)).error?.code).toBe('NOT_FOUND');
  });
});

describe('re-runs', () => {
  const input = interchange([ordersMessage('1'), ordersMessage('2').replace('UNS+S', 'XXX+S')]);

  it.each(['file', 'chunk'] as const)(
    'REQ-ENG-004 REQ-BLOB-001 AC10 a %s job run again after a crash at any step duplicates nothing',
    async (kind) => {
      for (const step of [...COMMIT_STEPS, 'tracking.takeLease'] as const) {
        if (step === 'tracking.commitSideEffects' || step === 'queue.send') continue;
        const world = await parseWorld();
        const file = await receive(world, input);
        const chunk = { index: 0, offset: 0, length: input.length };
        const options = kind === 'chunk' ? { chunk } : {};
        const [id] = kind === 'chunk' ? await cut(world, file, [chunk]) : [file.id];
        // The crash on takeLease must hit the failed child's lease, not the job's own.
        const crashed = crashAfter(world, step, step === 'tracking.takeLease' ? 2 : 1);
        await processFile(world, id as string, { ...options, deps: crashed.deps });
        expect(crashed.calls.at(-1)).toBe(step);
        const stored = await objects(world, file).catch(() => undefined);
        world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
        await processFile(world, id as string, options);
        expect(await objects(world, file)).toEqual(stored);

        const documents = await documentsOf(world, id as string);
        expect(documents.map((d) => d.status)).toEqual(['queued', 'error']);
        expect((await artifact(world, id as string)).status).toBe('ok');
        expect(await treeOf(world, documents[0] as Artifact)).toMatchObject({ rec: 'ORDERS_D96A' });
      }
    },
  );

  it('REQ-ENG-003 AC10 a failed child still under lease makes the job retry', async () => {
    const world = await parseWorld();
    const { id } = await receive(world, input);
    const { deps } = crashAfter(world, 'tracking.takeLease', 2);
    await processFile(world, id, { deps });
    const { tracking } = world.adapters;
    const file = await artifact(world, id);
    await tracking.transitionStatus(TENANT, id, {
      from: 'processing',
      to: 'queued',
      expectVersion: file.version,
    });
    expect(await processFile(world, id)).toEqual(['m1']);
    world.adapters.clock.advanceSeconds(2);
    expect(await processFile(world, id)).toEqual([]);
    expect((await documentsOf(world, id)).map((d) => d.status)).toEqual(['queued', 'error']);
  });
});

describe('next steps of the process job', () => {
  it('REQ-ENG-020 REQ-BLOB-004 a step gets each good document and its records land in the same chunk object', async () => {
    const world = await parseWorld();
    const bad = ordersMessage('2').replace('UNS+S', 'XXX+S');
    const file = await receive(world, interchange([ordersMessage('1'), bad, ordersMessage('3')]));
    const seen: unknown[] = [];
    const step: ProcessStep = ({ cdx }) => ({
      run: async ({ artifact: document, tree, inbound }) => {
        seen.push([document.controlRef, tree.rec, inbound.route.code]);
        const id = childId(document.id, 'translated', 0);
        const record = cdx.append('output', id, { from: document.controlRef });
        return (ref) => ({
          children: [
            {
              parentId: document.id,
              artifacts: [
                {
                  id,
                  kind: 'document',
                  direction: 'out',
                  stage: 'translated',
                  runId: RUN,
                  blob: ref(record),
                },
              ],
            },
          ],
        });
      },
    });
    expect(await processFile(world, file.id, { steps: [step] })).toEqual([]);
    expect(seen).toEqual([
      ['1', 'ORDERS_D96A', 'R'],
      ['3', 'ORDERS_D96A', 'R'],
    ]);
    const [, , third] = await documentsOf(world, file.id);
    const [output] = await documentsOf(world, third?.id as string);
    expect(output?.blob?.key).toBe(third?.tree?.key);
    expect(await treeOf(world, { ...output, tree: output?.blob } as Artifact)).toEqual({
      from: '3',
    });
  });
});
