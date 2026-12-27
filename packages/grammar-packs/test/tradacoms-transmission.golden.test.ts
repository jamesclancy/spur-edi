// WP-703b golden cases (section 17 Golden): one TRADACOMS transmission holding the messages of one
// or two files, each written with its own invented grammar (Q-895 option A point 3, Q-740). The
// output is read back message by message, each with the grammar its MHD names, and written again
// byte-equal (REQ-GRM-006).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createCodecRegistry,
  type Issue,
  type Node,
  parseDocument,
  tradacomsCodec,
  writeTradacomsTransmission,
} from '@spur/edi-core';
import { type EffectiveGrammar, grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { runGoldenCases } from '@spur/test-fixtures';
import { expect } from 'vitest';

const TYPES = ['WIDHDR_1', 'WIDGET_1', 'WIDTLR_1', 'WIDVAT_1'] as const;
const grammars = new Map<string, EffectiveGrammar>(
  TYPES.map((type) => {
    const url = new URL(`../golden/tradacoms-grammars/${type}.yaml`, import.meta.url);
    const doc = parseGrammar(readFileSync(url, 'utf8'), 'yaml');
    return [type, loadGrammar(`tradacoms/${type}@1`, grammarSource([doc])).compiled];
  }),
);
const registry = createCodecRegistry();
const root = fileURLToPath(new URL('../golden/', import.meta.url));

/** A case: STX fields by position, BAT..EOB or not, and each message as type, record, fields. */
interface Case {
  stx: Node['f'];
  batches?: boolean;
  messages: Array<[type: string, rec: string, f: Record<string, string>]>;
}

/** MHD, the one body record and MTR; the reference and the count are the writer's to fill. */
const message = ([type, rec, f]: Case['messages'][number]): Node => {
  const [code = '', version = ''] = type.split('_');
  return {
    rec: type,
    f: {},
    c: [
      { rec: 'MHD', f: { msgRef: '0', type: { code, version } } },
      { rec, f },
      { rec: 'MTR', f: { count: '0' } },
    ],
  };
};

const grammarOf = (type: string): EffectiveGrammar => {
  const grammar = grammars.get(type);
  if (grammar === undefined) throw new Error(`No sample grammar ${type}`);
  return grammar;
};

runGoldenCases(
  'tradacoms',
  (input) => {
    const spec = JSON.parse(input.toString('utf8')) as Case;
    const envelope = { stx: { rec: 'STX', f: spec.stx }, batches: spec.batches };
    const messages = spec.messages.map((m) => ({ tree: message(m), grammar: grammarOf(m[0]) }));
    const written = writeTradacomsTransmission(envelope, messages);
    const issues: Issue[] = [...written.issues];
    // Read back: one document per MHD..MTR, parsed with the grammar its MHD type names.
    const [interchange, ...more] = tradacomsCodec.scanEnvelope?.(written.bytes) ?? [];
    expect(more).toEqual([]);
    const read = interchange?.documents ?? [];
    const again = read.map(({ range, messageType }) => {
      const grammar = grammarOf(messageType ?? '');
      const bytes = written.bytes.subarray(range.start, range.end);
      const parsed = parseDocument(bytes, grammar, { registry });
      issues.push(...parsed.issues);
      return { tree: parsed.tree, grammar };
    });
    expect(again.map((m) => m.grammar.grammar.messageType)).toEqual(spec.messages.map((m) => m[0]));
    const rewritten = writeTradacomsTransmission(envelope, again);
    expect(Buffer.from(rewritten.bytes).equals(Buffer.from(written.bytes))).toBe(true);
    return { output: written.bytes, issues };
  },
  { root },
);
