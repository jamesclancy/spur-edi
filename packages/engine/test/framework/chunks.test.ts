import type { JobChunk } from '@spur/domain';
import { type InterchangeInfo, scanEdifactEnvelope, scanX12Envelope } from '@spur/edi-core';
import { describe, expect, it } from 'vitest';
import { MAX_CHUNK_BYTES, planChunks } from '../../src/index.ts';

const MIB = 1024 * 1024;
const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'latin1'));

/** EDIFACT ORDERS messages, each padded with free text to at least `size` bytes. */
function edifact(count: number, size = 0): Uint8Array {
  const text = `FTX+AAI+++${'X'.repeat(200)}'`;
  const body = text.repeat(Math.ceil(size / text.length));
  const lines = Math.ceil(size / text.length) + 3;
  const messages = Array.from(
    { length: count },
    (_, i) => `UNH+${i + 1}+ORDERS:D:96A:UN'BGM+220+PO-${i}+9'${body}UNT+${lines}+${i + 1}'`,
  );
  return bytes(`UNB+UNOC:3+S:14+R:14+261221:1200+IC1'${messages.join('')}UNZ+${count}+IC1'`);
}

/** X12 sets of the invented ZZ_DEMO_ORDER grammar (Q-007), padded with lines. */
function x12(count: number, size: number): Uint8Array {
  const blank = ' '.repeat(10);
  const isa = `ISA*00*${blank}*00*${blank}*ZZ*DEMOSENDER     *ZZ*DEMORECEIVER   *261221*1200*^*00501*000000001*0*T*:~`;
  const line = `ZLN*1*SKU:ACME-1*3~`;
  const lines = Math.ceil(size / line.length);
  const sets = Array.from({ length: count }, (_, i) => {
    const control = String(i + 1).padStart(4, '0');
    return `ST*ZZ1*${control}~ZHD*DEMO-${i}*20261221~${line.repeat(lines)}ZTT*${lines}~SE*${lines + 4}*${control}~`;
  });
  return bytes(
    `${isa}GS*ZZ*DEMOAPP*PARTNERAPP*20261221*1200*1*X*005010~${sets.join('')}GE*${count}*1~IEA*1*000000001~`,
  );
}

const documents = (scan: readonly InterchangeInfo[]) =>
  scan.flatMap((i) => i.documents.map((d) => d.range));

/** Documents per chunk; fails when a document is in no chunk, in two, or only partly in one. */
function perChunk(chunks: JobChunk[], ranges: ReturnType<typeof documents>): number[] {
  const counts = chunks.map(() => 0);
  for (const { start, end } of ranges) {
    const holders = chunks.filter((c) => start < c.offset + c.length && end > c.offset);
    expect(holders).toHaveLength(1);
    const [c] = holders as [JobChunk];
    expect(start >= c.offset && end <= c.offset + c.length).toBe(true);
    counts[c.index] = (counts[c.index] ?? 0) + 1;
  }
  return counts;
}

describe('planChunks', () => {
  it('REQ-ENG-008 AC11 1,200 small EDIFACT messages give 3 chunks of at most 500', () => {
    const input = edifact(1200);
    const chunks = planChunks(input, 'edifact');
    expect(chunks.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(perChunk(chunks, documents(scanEdifactEnvelope(input)))).toEqual([500, 500, 200]);
  });

  it('REQ-ENG-008 Q-218 AC11 a 9 MiB X12 file splits under 4 MiB between transaction sets', () => {
    const input = x12(40, (9 * MIB) / 40);
    expect(input.length).toBeGreaterThan(9 * MIB);
    const chunks = planChunks(input, 'x12');
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(MAX_CHUNK_BYTES);
    const counts = perChunk(chunks, documents(scanX12Envelope(input)));
    expect(counts.reduce((a, b) => a + b, 0)).toBe(40);
  });

  it('REQ-ENG-008 AC11 a single 5 MiB document is one chunk', () => {
    const input = edifact(1, 5 * MIB);
    const chunks = planChunks(input, 'edifact');
    expect(perChunk(chunks, documents(scanEdifactEnvelope(input)))).toEqual([1]);
    expect(chunks[0]?.length).toBeGreaterThan(5 * MIB);
  });

  it('REQ-ENG-008 a document over the limit is alone between its neighbours', () => {
    const small = Buffer.from(edifact(1)).toString('latin1');
    const input = bytes(small + Buffer.from(edifact(1, 5 * MIB)).toString('latin1') + small);
    const chunks = planChunks(input, 'edifact');
    expect(perChunk(chunks, documents(scanEdifactEnvelope(input)))).toEqual([1, 1, 1]);
  });

  it.each([
    ['csv', bytes('a;b\n'.repeat(2 * MIB))],
    ['raw', bytes('x'.repeat(5 * MIB))],
    ['edifact', edifact(500)],
    ['x12', bytes('not an interchange')],
  ] as const)(
    'REQ-ENG-008 AC11 %s input that is not cut gives one chunk of the whole file',
    (editype, input) => {
      expect(planChunks(input, editype)).toEqual([{ index: 0, offset: 0, length: input.length }]);
    },
  );

  it('REQ-ENG-008 an empty file has no chunk', () => {
    expect(planChunks(new Uint8Array(), 'edifact')).toEqual([]);
  });
});
