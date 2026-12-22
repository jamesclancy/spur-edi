// Seeded inputs (WP-113 AC6): the same seed gives byte-identical files on every machine, and every
// codec reads its input in full, with the document and record counts the generator states.
import { createHash } from 'node:crypto';
import { createCodecRegistry, parseEdifactInterchange } from '@spur/edi-core';
import { describe, expect, it } from 'vitest';
import { BULK_DOCUMENT_BYTES, DOCUMENT_BYTES, generateInput } from '../src/generate.ts';
import { benchGrammar } from '../src/grammars.ts';
import { Rng } from '../src/random.ts';
import { CODECS, type Codec } from '../src/schema.ts';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const registry = createCodecRegistry();

describe('seeded generators', () => {
  it.each(CODECS)('REQ-GRM-014 AC6 %s: the same seed gives byte-identical files', (codec) => {
    for (const profile of ['orders', 'bulk'] as const) {
      const a = generateInput(codec, { seed: 7, bytes: 100_000, profile });
      const b = generateInput(codec, { seed: 7, bytes: 100_000, profile });
      expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
      expect(a.documents).toBe(b.documents);
    }
    const other = generateInput(codec, { seed: 8, bytes: 100_000 });
    expect(sha256(other.bytes)).not.toBe(
      sha256(generateInput(codec, { seed: 7, bytes: 100_000 }).bytes),
    );
  });

  // Pinned digests: a change to a generator changes G1 inputs, so it must show up in review and
  // the committed report must be made again.
  it('REQ-GRM-014 AC6 inputs are pinned by digest, so runs on different machines compare', () => {
    const digests = Object.fromEntries(
      CODECS.map((codec) => [
        codec,
        sha256(generateInput(codec, { seed: 113, bytes: 20_000 }).bytes).slice(0, 16),
      ]),
    );
    expect(digests).toMatchInlineSnapshot(`
      {
        "csv": "f7250569e81df19e",
        "edifact": "67c0a105be9f95bd",
        "fixed": "687bfb1fc2f503c6",
        "json": "be8a474f62cc7396",
        "x12": "17094462a9ad07fc",
        "xml": "16a4de7e6f55f204",
      }
    `);
  });

  it('REQ-GRM-014 AC6 the random stream is fixed for a seed', () => {
    const rng = new Rng(113);
    expect([
      rng.next(),
      rng.int(1, 6),
      rng.digits(4),
      rng.alnum(4),
      rng.text(12),
      rng.amount(3),
    ]).toMatchInlineSnapshot(`
      [
        0.7169695552438498,
        5,
        "4341",
        "R021",
        "FLAT STEEL S",
        "275.52",
      ]
    `);
  });

  it.each(CODECS)(
    'REQ-GRM-014 %s: the input reaches the requested size and ends there',
    (codec) => {
      const small = generateInput(codec, { seed: 1, bytes: 50_000 });
      expect(small.bytes.length).toBeGreaterThanOrEqual(50_000);
      expect(small.bytes.length).toBeLessThan(50_000 + 2 * BULK_DOCUMENT_BYTES);
    },
  );

  it.each([
    ['edifact', 'orders', DOCUMENT_BYTES],
    ['x12', 'orders', DOCUMENT_BYTES],
    ['edifact', 'bulk', BULK_DOCUMENT_BYTES],
    ['x12', 'bulk', BULK_DOCUMENT_BYTES],
  ] as const)(
    'REQ-GRM-014 %s %s documents are about their target size',
    (codec, profile, target) => {
      const input = generateInput(codec, { seed: 3, bytes: 20 * target, profile });
      const average = input.bytes.length / input.documents;
      expect(average).toBeGreaterThan(target * 0.9);
      expect(average).toBeLessThan(target * 1.05);
    },
  );

  it.each(
    CODECS.flatMap((codec) =>
      (['orders', 'bulk'] as const).map((profile) => [codec, profile] as const),
    ),
  )(
    'REQ-GRM-014 %s %s: the codec reads the input without issues and the stated counts',
    (codec: Codec, profile) => {
      const input = generateInput(codec, { seed: 5, bytes: 60_000, profile });
      const grammar = benchGrammar(codec);
      const tokens = registry.get(codec).tokenize(input.bytes, grammar);
      const records = [...tokens.records];
      expect(tokens.issues).toEqual([]);
      if (input.records !== null) expect(records).toHaveLength(input.records);
      const documents = tokens.interchanges?.reduce((n, ic) => n + ic.documents.length, 0) ?? 1;
      expect(documents).toBe(input.documents);
      if (codec === 'edifact') {
        const parsed = parseEdifactInterchange(input.bytes, grammar);
        expect(parsed.documents.flatMap((d) => d.issues)).toEqual([]);
      }
    },
  );
});
