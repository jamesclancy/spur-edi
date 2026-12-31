// WP-206 AC7 (REQ-GRM-013, section 18 minimum): types generated for every message of the D.96A
// pack type-check together with @spur/mapping-sdk in one program, with no TS2590 or other
// error, within a recorded time bound.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CodeDoc,
  type GrammarDocument,
  generateMessageTypes,
  grammarSource,
  parseGrammar,
  type ResolvedGrammar,
  resolveGrammar,
  type StructureNode,
} from '@spur/grammar';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import { d96aPack, releasePack } from './local-pack.ts';

// Q-1095: the D.96A pack is not committed; the pack test runs on a locally generated pack or
// on one generated from the UNECE sources, and is skipped otherwise.
const pack = d96aPack();
afterAll(() => releasePack(pack));
if (pack.dir === undefined) console.info(`D96A typegen test skipped: ${pack.reason}`);
const PACK = pack.dir ?? '';
const HERE = fileURLToPath(new URL('.', import.meta.url));
const GENERATED = join(HERE, '__d96a_generated__.d.ts');
const USES = join(HERE, '__d96a_uses__.ts');

/** Measured about 15 s on a laptop (125 messages, 16 MB of declarations); the bound leaves room for a shared CI runner. */
const TIME_BOUND_MS = 90_000;

const manifest: { messages: string[]; codeLists: string[] } =
  pack.dir === undefined
    ? { messages: [], codeLists: [] }
    : JSON.parse(readFileSync(join(PACK, 'manifest.json'), 'utf8'));
const docs = manifest.messages.map((type) =>
  parseGrammar(readFileSync(join(PACK, `${type}.json`), 'utf8'), 'json'),
);
const codeLists = new Map<string, CodeDoc[]>(
  manifest.codeLists.map((id) => {
    const file = JSON.parse(readFileSync(join(PACK, 'codes', `${id}.json`), 'utf8')) as {
      entries: Record<string, { meaning?: string }>;
    };
    return [
      id,
      Object.entries(file.entries).map(([code, e]) => ({ code, meaning: e.meaning ?? '' })),
    ];
  }),
);

/** The deepest path of a message, each step with a filter or index (section 9 forms). */
function deepestPath(nodes: readonly StructureNode[], steps: string[] = []): string[] {
  let best = steps;
  for (const node of nodes) {
    const name = node.group ?? (node.record as string);
    const here = [...steps, `${name}${steps.length % 2 === 0 ? '[1]' : '[last]'}`];
    const deeper = node.children === undefined ? here : deepestPath(node.children, here);
    if (deeper.length > best.length) best = deeper;
  }
  return best;
}

function firstField(doc: GrammarDocument): string {
  for (const record of Object.values(doc.records ?? {})) {
    for (const f of record.fields ?? []) {
      const sub = f.composite?.[0];
      return sub === undefined ? f.id : `${f.id}.${sub.id}`;
    }
  }
  throw new Error(`${doc.messageType} has no fields`);
}

/** Uses every generated message type, so tsc must build each path and field union. */
function usesOf(grammars: readonly GrammarDocument[]): string {
  const lines = ["import type { FieldOf, PathOf } from '@spur/mapping-sdk';"];
  grammars.forEach((doc, i) => {
    const m = JSON.stringify(doc.messageType);
    const path = deepestPath(doc.structure ?? []);
    lines.push(
      `export const p${i}: PathOf<${m}> = ${JSON.stringify(path.join('/'))};`,
      `export const r${i}: PathOf<${m}> = ${JSON.stringify(path.slice(1).join('/'))};`,
      `export const f${i}: FieldOf<${m}> = ${JSON.stringify(firstField(doc))};`,
      '// @ts-expect-error not a path',
      `export const x${i}: PathOf<${m}> = 'NOPE/NOT_A_STEP';`,
      '// @ts-expect-error not a field',
      `export const y${i}: FieldOf<${m}> = 'X9999';`,
    );
  });
  return `${lines.join('\n')}\n`;
}

function compile(files: Map<string, string>): string[] {
  const configPath = ts.findConfigFile(HERE, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath) throw new Error('tsconfig.json not found');
  const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, join(HERE, '..'));
  const options = { ...parsed.options, skipLibCheck: false, noEmit: true, types: [] };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => {
    const text = files.get(name);
    return text === undefined
      ? getSourceFile(name, version, ...rest)
      : ts.createSourceFile(name, text, version, true);
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => files.has(name) || fileExists(name);
  const program = ts.createProgram([...files.keys()], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const text = ts.flattenDiagnosticMessageText(d.messageText, '\n');
    const at =
      d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
    return `${d.file?.fileName ?? ''}:${(at?.line ?? -1) + 1} TS${d.code} ${text}`;
  });
}

describe.skipIf(pack.dir === undefined)('D96A pack typegen (WP-206)', () => {
  it(
    'REQ-GRM-013 AC7 types for every D.96A message type-check together with the SDK, no TS2590',
    () => {
      const started = performance.now();
      const source = grammarSource(docs);
      const resolved: ResolvedGrammar[] = docs.map((d) =>
        resolveGrammar({ editype: d.editype, messageType: d.messageType }, source),
      );
      const text = generateMessageTypes(resolved, { codeLists: (id) => codeLists.get(id) });
      expect(text).not.toContain('size guard');
      const errors = compile(
        new Map([
          [GENERATED, text],
          [USES, usesOf(docs)],
        ]),
      );
      const elapsed = performance.now() - started;
      expect(errors).toEqual([]);
      expect(elapsed).toBeLessThan(TIME_BOUND_MS);
    },
    TIME_BOUND_MS + 30_000,
  );
});

describe('v1.1 sample typegen (WP-701 AC8, CR-043)', () => {
  const SAMPLES = fileURLToPath(new URL('../samples/', import.meta.url));
  const paths = [
    'tradacoms/ZZDEMO_1.sample.yaml',
    'idoc/ZZDEMO01.sample.yaml',
    'xlsx/acme_order_v1.sample.yaml',
    'template/acme_letter_v1.sample.yaml',
  ];
  const samples = paths.map((p) => parseGrammar(readFileSync(join(SAMPLES, p), 'utf8'), 'yaml'));

  it('REQ-GRM-013 CR-043 generates types for each new sample that type-check with the SDK', () => {
    const source = grammarSource(samples);
    const resolved = samples.map((d) =>
      resolveGrammar({ editype: d.editype, messageType: d.messageType }, source),
    );
    const text = generateMessageTypes(resolved);
    for (const doc of samples) expect(text).toContain(JSON.stringify(doc.messageType));
    const errors = compile(
      new Map([
        [join(HERE, '__v11_generated__.d.ts'), text],
        [join(HERE, '__v11_uses__.ts'), usesOf(samples)],
      ]),
    );
    expect(errors).toEqual([]);
  }, 60_000);
});
