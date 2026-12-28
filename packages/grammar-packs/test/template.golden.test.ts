// WP-706 AC1 golden cases (section 17 Golden): trees rendered through a template grammar (Q-744
// point 2) match the committed text. golden_letter_v1 covers nested `each` over groups, `if` on
// present and absent fields, composite and repeated field addresses, a literal `{{` and paths that
// match nothing; acme_letter_v1 is the shipped sample.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createCodecRegistry,
  createFieldValidator,
  NO_CODE_LISTS,
  type Node,
  serializeDocument,
} from '@spur/edi-core';
import { type EffectiveGrammar, grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { runGoldenCases } from '@spur/test-fixtures';

const yaml = (path: string) =>
  parseGrammar(readFileSync(new URL(path, import.meta.url), 'utf8'), 'yaml');
const docs = [
  yaml('../golden/template-grammars/golden_letter_v1.yaml'),
  yaml('../samples/template/acme_letter_v1.sample.yaml'),
];
const grammars = new Map<string, EffectiveGrammar>(
  docs.map((doc) => [
    doc.messageType,
    loadGrammar(`template/${doc.messageType}@1`, grammarSource(docs)).compiled,
  ]),
);
const registry = createCodecRegistry();
const validateFields = createFieldValidator({ codeLists: NO_CODE_LISTS });
const root = fileURLToPath(new URL('../golden/', import.meta.url));

runGoldenCases(
  'template',
  (input) => {
    const spec = JSON.parse(input.toString('utf8')) as { grammar: string; tree: Node };
    const grammar = grammars.get(spec.grammar);
    if (grammar === undefined) throw new Error(`No golden grammar ${spec.grammar}`);
    const written = serializeDocument(spec.tree, grammar, { registry, validateFields });
    return { output: written.bytes, issues: written.issues };
  },
  { root },
);
