// Large JSON arrays: cut by element ranges, each element processed once (Q-265 point 2).
import { childId, type JobChunk } from '@spur/domain';
import { type ByteRange, jsonArrayRanges } from '@spur/edi-core';
import type { Artifact } from '@spur/ports';
import * as fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { LEASE_SECONDS, MAX_CHUNK_BYTES, planChunks } from '../../src/index.ts';
import { COMMIT_STEPS, crashAfter, TENANT } from '../framework/support.ts';
import {
  chunkIds,
  drainProcess,
  incoming,
  type ReceiveWorld,
  receive,
  receiveWorld,
} from '../receive/support.ts';
import {
  artifact,
  blobText,
  bytesOf,
  configure,
  documentsOf,
  issuesOf,
  parseFile,
  parseWorld,
  processFile,
  treeOf,
} from './support.ts';

const MIB = 1024 * 1024;
const LEG = { leg: { messageType: 'acme_order_v1' } };

const order = (n: number): string =>
  JSON.stringify({
    header: {
      orderNumber: `PO-${n}`,
      orderDate: '2026-12-21',
      buyer: { id: 'B-7', name: 'A "]" , [' },
    },
    lines: [{ lineNumber: 1, item: 'WIDGET-9', quantity: 4 }],
  });
const orders = (count: number): string[] => Array.from({ length: count }, (_, i) => order(i + 1));
/** An element of exactly `size` bytes. */
const padded = (size: number): string => `{"a":"${'x'.repeat(size - 8)}"}`;
const text = (bytes: Uint8Array, { start, end }: ByteRange): string =>
  Buffer.from(bytes.subarray(start, end)).toString('utf8');

async function jsonWorld(): Promise<ReceiveWorld> {
  const world = await receiveWorld();
  await configure(world, LEG);
  return world;
}

/** Elements per chunk; fails when an element is in no chunk, in two, or only partly in one. */
function perChunk(chunks: JobChunk[], bytes: Uint8Array): number[] {
  const counts = chunks.map(() => 0);
  for (const { start, end } of jsonArrayRanges(bytes) ?? []) {
    const holders = chunks.filter((c) => start < c.offset + c.length && end > c.offset);
    expect(holders).toHaveLength(1);
    const [c] = holders as [JobChunk];
    expect(start >= c.offset && end <= c.offset + c.length).toBe(true);
    counts[c.index] = (counts[c.index] ?? 0) + 1;
  }
  return counts;
}

describe('planChunks on JSON', () => {
  it('REQ-ENG-008 AC1 1,200 small elements give 3 chunks of at most 500', () => {
    const input = bytesOf(`\uFEFF [${orders(1_200).join(' ,\n')}]\n`);
    const chunks = planChunks(input, 'json');
    expect(chunks.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(perChunk(chunks, input)).toEqual([500, 500, 200]);
  });

  it('REQ-ENG-008 AC2 few large elements are cut under 4 MiB, a larger one is alone', () => {
    const sizes = [1.5, 1.5, 1.5, 5, 1, 1].map((n) => n * MIB);
    const input = bytesOf(`[${sizes.map(padded).join(',')}]`);
    const chunks = planChunks(input, 'json');
    expect(perChunk(chunks, input)).toEqual([2, 1, 1, 2]);
    expect(chunks.map((c) => c.length > MAX_CHUNK_BYTES)).toEqual([false, false, true, false]);
    expect(chunks[2]?.length).toBe(5 * MIB);
  });

  it.each([
    ['500 elements under 4 MiB', `[${orders(500).join(',')}]`],
    ['a small object', order(1)],
    ['an object over 4 MiB', `{"rows":[${Array(501).fill(padded(10_000)).join(',')}]}`],
    ['an empty array', '[]'],
    ['a malformed array of 1,200 elements', `[${orders(1_200).join(',')}`],
    ['an array of 1,200 with one bad element', `[${orders(1_200).join(',')},{"a":}]`],
  ])('REQ-ENG-008 AC5 %s gives one chunk of the whole file', (_name, input) => {
    const bytes = bytesOf(input);
    expect(planChunks(bytes, 'json')).toEqual([{ index: 0, offset: 0, length: bytes.length }]);
  });
});

describe('element ranges', () => {
  const space = fc.stringMatching(/^[ \t\r\n]{0,3}$/);
  const awkward = fc.stringMatching(/^[[\]{},:"\\\n aé€😀]{0,12}$/u);
  const { value } = fc.letrec<{ value: unknown }>((tie) => ({
    value: fc.oneof(
      { maxDepth: 4 },
      fc.constantFrom(null, true, false),
      fc.double({ noNaN: true, noDefaultInfinity: true }),
      awkward,
      fc.string({ unit: 'binary' }),
      fc.array(tie('value'), { maxLength: 4 }),
      fc.dictionary(awkward, tie('value'), { maxKeys: 4 }),
    ),
  }));

  it('REQ-ENG-008 AC3 the ranges parse to exactly the elements JSON.parse gives', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(space, value, space, fc.constantFrom(0, 1, 2)), { maxLength: 12 }),
        fc.boolean(),
        space,
        space,
        (items, bom, before, after) => {
          const body = items.map(([a, v, b, indent]) => a + JSON.stringify(v, null, indent) + b);
          const json = `${before}[${body.join(',')}${items.length === 0 ? before : ''}]${after}`;
          const bytes = bytesOf((bom ? '\uFEFF' : '') + json);
          const found = jsonArrayRanges(bytes)?.map((r) => JSON.parse(text(bytes, r)));
          expect(found).toEqual(JSON.parse(json));
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('the parse stage', () => {
  describe('an array of 1,200 orders', () => {
    const elements = orders(1_200);
    const input = `[${elements.join(',\n')}]`;
    let world: ReceiveWorld;
    let file: Artifact;
    beforeAll(async () => {
      world = await jsonWorld();
      ({ artifact: file } = await receive(world, incoming(input, 'orders.json')));
      await drainProcess(world);
    }, 60_000);

    it('REQ-ENG-008 REQ-BLOB-004 AC1 three jobs create 1,200 documents, each once, at their byte ranges', async () => {
      expect(world.batches.flat().map((j) => j.chunk?.index)).toEqual([0, 1, 2]);
      const ids = chunkIds(file.id);
      const perJob = await Promise.all(ids.map((id) => documentsOf(world, id)));
      expect(perJob.map((d) => d.length)).toEqual([500, 500, 200]);
      const documents = perJob.flat();
      expect(documents.every((d) => d.status === 'queued')).toBe(true);
      const bytes = bytesOf(input);
      const found = documents.map(({ blob }) => {
        const { offset = 0, length = 0 } = blob ?? {};
        return text(bytes, { start: offset, end: offset + length }).trim();
      });
      expect(found).toEqual(elements);
      const last = documents.at(-1) as Artifact;
      expect((await blobText(world, last.blob)).trim()).toBe(elements.at(-1));
      expect(JSON.stringify(await treeOf(world, last))).toContain('PO-1200');
    });

    it('REQ-ENG-008 AC1 the document index counts from the start of the file', async () => {
      const [, second = ''] = chunkIds(file.id);
      const documents = await documentsOf(world, second);
      expect(documents.map((d) => d.id)).toEqual(
        Array.from({ length: 500 }, (_, i) => childId(second, 'parsed', 500 + i)),
      );
    });
  });

  it.each(COMMIT_STEPS.filter((s) => s !== 'tracking.commitSideEffects' && s !== 'queue.send'))(
    'REQ-ENG-004 AC6 every chunk job run again after a crash after %s duplicates nothing',
    async (step) => {
      const world = await jsonWorld();
      const { artifact: file } = await receive(
        world,
        incoming(`[${orders(1_200).join(',')}]`, 'orders.json'),
      );
      const jobs = world.batches.flat();
      expect(jobs).toHaveLength(3);
      for (const { artifactId: id, chunk } of jobs) {
        const options = { chunk: chunk as JobChunk };
        const crashed = crashAfter(world, step);
        await processFile(world, id, { ...options, deps: crashed.deps });
        expect(crashed.calls.at(-1)).toBe(step);
        world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
        await processFile(world, id, options);
        await processFile(world, id, options);
        expect((await artifact(world, id)).status).toBe('ok');
      }
      const ids = chunkIds(file.id);
      const documents = (await Promise.all(ids.map((id) => documentsOf(world, id)))).flat();
      expect(documents).toHaveLength(1_200);
      expect(new Set(documents.map((d) => d.blob?.offset)).size).toBe(1_200);
    },
    60_000,
  );

  it.each([
    ['no closing bracket', `[${order(1)},${order(2)}`],
    ['a trailing comma', `[${order(1)},]`],
    ['text after the array', `[${order(1)}] x`],
    ['a missing comma', `[${order(1)},${order(2)} ${order(3)}]`],
    ['a bad element', `[${order(1)},{"a":}]`],
    ['a byte order mark in an element', `[${order(1)},\uFEFF${order(2)}]`],
    // Read by its brackets alone, the second element would be a document of its own.
    ['unescaped quotes', `[{"a":"x" },${order(1)},{ "y"}]`],
    ['1,200 elements and no end', `[${orders(1_200).join(',')}`],
    ['1,200 elements and a bad one', `[${orders(1_200).join(',')},{"a":}]`],
  ])('REQ-ENG-008 AC4 an array with %s fails its file without documents', async (_name, input) => {
    const world = await jsonWorld();
    const { artifact: file } = await receive(world, incoming(input, 'orders.json'));
    await drainProcess(world);
    const failed = await artifact(world, file.id);
    expect(failed).toMatchObject({ status: 'error', error: { code: 'PARSE_SYNTAX' } });
    expect(issuesOf(failed)[0]?.offset).toBeGreaterThan(0);
    expect((await world.adapters.tracking.listChildren(TENANT, file.id)).items).toEqual([]);
  });

  it('REQ-GRM-004 AC4 a valid element that breaks its grammar fails alone', async () => {
    const world = await parseWorld(LEG);
    const { file, documents } = await parseFile(world, `[${order(1)},{"a":1},7,${order(2)}]`);
    expect(file.status).toBe('ok');
    expect(documents.map((d) => d.status)).toEqual(['queued', 'error', 'error', 'queued']);
  });
});
