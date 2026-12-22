// The measured operations and the child run, in-process on small inputs (WP-113).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runChild } from '../src/child.ts';
import { generateInput } from '../src/generate.ts';
import { benchGrammar } from '../src/grammars.ts';
import { isComplete, prepare, runOperation } from '../src/operations.ts';
import { CODECS, type Codec, OPERATIONS, SCAN_CODECS } from '../src/schema.ts';

const dir = mkdtempSync(join(tmpdir(), 'spur-codec-bench-ops-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const input = (codec: Codec) => generateInput(codec, { seed: 9, bytes: 30_000 });

describe('operations', () => {
  it.each(CODECS)(
    'REQ-GRM-014 %s: tokenize, parse and serialize read or write the whole input',
    (codec) => {
      const generated = input(codec);
      const grammar = benchGrammar(codec);
      const tokenized = runOperation({
        codec,
        operation: 'tokenize',
        grammar,
        input: generated.bytes,
      });
      expect(tokenized).toMatchObject({ bytes: generated.bytes.length, issues: 0, complete: true });
      expect(tokenized.documents).toBe(generated.documents);
      if (generated.records !== null) expect(tokenized.records).toBe(generated.records);
      const parsed = runOperation({ codec, operation: 'parse', grammar, input: generated.bytes });
      expect(parsed).toMatchObject({
        bytes: generated.bytes.length,
        documents: generated.documents,
        complete: true,
      });
      const serialized = runOperation({
        codec,
        operation: 'serialize',
        grammar,
        input: generated.bytes,
      });
      expect(serialized.bytes).toBeGreaterThan(generated.bytes.length * 0.5);
      expect(serialized.complete).toBe(true);
      // Serialize counts the documents it writes, as parse counts those it reads.
      expect(serialized.documents).toBe(generated.documents);
    },
  );

  it.each([...SCAN_CODECS])('REQ-ENG-008 %s: scan finds every document', (codec) => {
    const generated = input(codec);
    const scanned = runOperation({
      codec,
      operation: 'scan',
      grammar: benchGrammar(codec),
      input: generated.bytes,
    });
    expect(scanned).toMatchObject({
      documents: generated.documents,
      records: null,
      complete: true,
    });
  });

  it('REQ-ENG-008 a codec without an envelope scan cannot be scanned', () => {
    expect(() =>
      runOperation({
        codec: 'csv',
        operation: 'scan',
        grammar: benchGrammar('csv'),
        input: input('csv').bytes,
      }),
    ).toThrow('The csv codec has no envelope scan');
  });

  it('REQ-GRM-014 serialize reuses prepared trees', () => {
    const generated = input('edifact');
    const grammar = benchGrammar('edifact');
    const prepared = prepare('edifact', generated.bytes, grammar);
    expect(prepared.trees).toHaveLength(generated.documents);
    const written = runOperation({
      codec: 'edifact',
      operation: 'serialize',
      grammar,
      input: new Uint8Array(),
      prepared,
    });
    expect(written).toMatchObject({ documents: generated.documents, issues: 0 });
  });

  it('REQ-GRM-014 an EDIFACT input without an interchange cannot be serialized', () => {
    const bare = new TextEncoder().encode("UNH+1+ORDERS:D:96A:UN'BGM+220+1+9'UNT+3+1'");
    expect(() => prepare('edifact', bare, benchGrammar('edifact'))).toThrow('has no interchange');
  });

  it('REQ-GRM-004 a run that stopped at the node bound is not complete', () => {
    const stop = {
      code: 'PARSE_STRUCTURE',
      severity: 'error',
      message: 'Segment 9: more than 9 records; the rest is not read',
    } as const;
    expect(isComplete([stop])).toBe(false);
    expect(isComplete([{ ...stop, severity: 'warning' }])).toBe(true);
    expect(isComplete([{ ...stop, message: 'Mandatory record DTM is missing' }])).toBe(true);
  });
});

describe('child run in-process', () => {
  const files = (codec: Codec) => {
    const inputPath = join(dir, `${codec}.input`);
    const warmupPath = join(dir, `${codec}-warmup.input`);
    writeFileSync(inputPath, input(codec).bytes);
    writeFileSync(warmupPath, generateInput(codec, { seed: 9, bytes: 6_000 }).bytes);
    return { inputPath, warmupPath };
  };

  it.each(OPERATIONS.map((op) => [op] as const))(
    'REQ-GRM-014 %s: times every iteration and reports memory',
    (operation) => {
      const result = runChild({
        codec: 'edifact',
        operation,
        ...files('edifact'),
        iterations: 2,
        capBytes: 4 * 1024 ** 3,
      });
      expect(result.times).toHaveLength(2);
      expect(result).toMatchObject({ codec: 'edifact', operation, complete: true });
      expect(result.memory.baselineRss).toBeGreaterThan(0);
    },
  );

  it('Q-032 a run past the memory cap fails', () => {
    expect(() =>
      runChild({
        codec: 'csv',
        operation: 'tokenize',
        ...files('csv'),
        iterations: 1,
        capBytes: 1024,
      }),
    ).toThrow(/passed the cap/);
  });
});
