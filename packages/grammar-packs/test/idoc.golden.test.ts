// WP-704 golden cases for the IDoc codec (section 17 Golden) on the fictional ZZDEMO01 sample
// (Q-740). Each file is split at its control records as the engine splits it (Q-742 point 2); each
// IDoc is parsed and written back. Every input is canonical, so output must be byte-equal
// (REQ-GRM-006). The record positions are provisional (Q-826).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createCodecRegistry,
  hasErrors,
  type Issue,
  idocCodec,
  type Node,
  parseDocument,
  serializeDocument,
} from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { runGoldenCases } from '@spur/test-fixtures';
import { expect } from 'vitest';

const sample = parseGrammar(
  readFileSync(new URL('../samples/idoc/ZZDEMO01.sample.yaml', import.meta.url), 'utf8'),
  'yaml',
);
const grammar = loadGrammar('idoc/ZZDEMO01@1', grammarSource([sample])).compiled;
const registry = createCodecRegistry();
const root = fileURLToPath(new URL('../golden/', import.meta.url));

runGoldenCases(
  'idoc',
  (input) => {
    const trees: Node[] = [];
    const issues: Issue[] = [];
    const outputs: Uint8Array[] = [];
    const interchanges = idocCodec.scanEnvelope?.(input) ?? [];
    expect(interchanges.length).toBeGreaterThan(0);
    for (const { documents } of interchanges) {
      for (const { range } of documents) {
        const parsed = parseDocument(input.subarray(range.start, range.end), grammar, { registry });
        const written = serializeDocument(parsed.tree, grammar, { registry });
        trees.push(parsed.tree);
        issues.push(...parsed.issues, ...written.issues);
        outputs.push(written.bytes);
        if (!hasErrors(written.issues)) expect(written.issues).toEqual([]);
      }
    }
    const output = Buffer.concat(outputs);
    // AC1: byte-equal, so SEGNUM, PSGNUM and HLEVEL were recomputed to the input's values. The
    // input is the expected output, so no copy of it is stored.
    expect(output.equals(input)).toBe(true);
    return { tree: trees, issues };
  },
  { root },
);
