// The envelope examples of docs/guide/envelopes.md (WP-906 deliverable 3). The page shows, for
// each example, the profile layers, the values of one run (time, test flag, control numbers) and
// the interchange. This module reads those blocks and writes the interchange again with the real
// writers of packages/edi-core, from the layers merged as the engine merges them (REQ-ENV-005).
//
// A block is a fenced code block whose info string names the example:
//   ```json example=x12 layer=<name>   one profile layer, lowest first
//   ```json example=x12 run            the run values
//   ```text example=x12 output         the interchange, byte for byte
//   ```text example=x12 lines          the same interchange with a line break after each segment
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CompleteEnvelopeSettings,
  completeEnvelopeSettingsSchema,
  envelopeProfileSettingsSchema,
  resolveEnvelopeSettings,
  x12FunctionalId,
} from '@spur/domain';
import {
  createCodecRegistry,
  type Node,
  parseDocument,
  parseEdifactInterchange,
  writeEdifactInterchange,
  writeX12Interchange,
} from '@spur/edi-core';
import {
  type EffectiveGrammar,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';
import { z } from 'zod';

export const GUIDE_DIR = fileURLToPath(new URL('../../../../docs/guide', import.meta.url));
const SAMPLES_DIR = dirname(
  fileURLToPath(import.meta.resolve('@spur/grammar-packs/samples/manifest.json')),
);

/** One fenced code block of a page, with its info string and its exact text. */
export interface Block {
  readonly lang: string;
  readonly info: string;
  readonly text: string;
  readonly line: number;
}

/** The fenced code blocks of a markdown page, in order. */
export function codeBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  const lines = markdown.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = /^```(\S*)(.*)$/.exec(lines[i] ?? '');
    if (open === null) continue;
    const end = lines.findIndex((l, j) => j > i && l === '```');
    if (end === -1) throw new Error(`Unclosed code block at line ${i + 1}`);
    blocks.push({
      lang: open[1] ?? '',
      info: (open[2] ?? '').trim(),
      text: lines.slice(i + 1, end).join('\n'),
      line: i + 1,
    });
    i = end;
  }
  return blocks;
}

/** The page's text outside fenced code blocks. */
export function prose(markdown: string): string {
  return markdown.replace(/^```[^\n]*\n[\s\S]*?\n```$/gm, '');
}

const numbers = z.record(z.string(), z.string().regex(/^\d+$/));
const runSchema = z.strictObject({
  /** When the inbound file was received; envelope dates and times are this instant in UTC. */
  receivedAt: z.iso.datetime(),
  /** The document's test flag. */
  test: z.boolean(),
  /** The control numbers as the counters give them, already in their written width. */
  numbers,
});
export type RunValues = z.infer<typeof runSchema>;

/** One example of the page: its layers, run values and the interchange it shows. */
export interface Example {
  readonly name: string;
  readonly layers: ReadonlyArray<{ readonly name: string; readonly settings: unknown }>;
  readonly run: RunValues;
  readonly output: string;
  readonly lines: string | undefined;
}

/** The examples of a page, keyed by name. */
export function examples(markdown: string): Map<string, Example> {
  const found = new Map<string, Example>();
  const parts = new Map<
    string,
    { layers: Example['layers'][number][]; run?: unknown; output?: string; lines?: string }
  >();
  for (const block of codeBlocks(markdown)) {
    const m = /^example=(\S+)\s+(layer=(\S+)|run|output|lines)$/.exec(block.info);
    if (m === null) continue;
    const name = m[1] as string;
    const part = parts.get(name) ?? { layers: [] };
    parts.set(name, part);
    if (m[3] !== undefined) part.layers.push({ name: m[3], settings: JSON.parse(block.text) });
    else if (m[2] === 'run') part.run = JSON.parse(block.text);
    else if (m[2] === 'output') part.output = block.text;
    else part.lines = block.text;
  }
  for (const [name, part] of parts) {
    if (part.output === undefined) throw new Error(`Example ${name} has no output block`);
    found.set(name, {
      name,
      layers: part.layers,
      run: runSchema.parse(part.run),
      output: part.output,
      lines: part.lines,
    });
  }
  return found;
}

/** The layers merged as the envelope stage merges them, then checked complete (REQ-ENV-005). */
export function resolvedSettings(example: Example): CompleteEnvelopeSettings {
  const layers = example.layers.map((l) => envelopeProfileSettingsSchema.parse(l.settings));
  if (layers.length < 1 || layers.length > 3) throw new Error('One to three layers');
  const [tenant, forEditype, partner] =
    layers.length === 2 ? [layers[0], undefined, layers[1]] : layers;
  return completeEnvelopeSettingsSchema.parse(resolveEnvelopeSettings(tenant, forEditype, partner));
}

/** `CCYYMMDD` and `HHmm` of an instant in UTC, as the envelope stage writes them. */
export function stamp(iso: string): { date: string; time: string } {
  const digits = new Date(iso).toISOString().replace(/\D/g, '');
  return { date: digits.slice(0, 8), time: digits.slice(8, 12) };
}

const x12Doc: GrammarDocument = parseGrammar(
  readFileSync(join(SAMPLES_DIR, 'x12/ZZ_DEMO_ORDER.sample.yaml'), 'utf8'),
  'yaml',
);
export const x12Grammar: EffectiveGrammar = loadGrammar(
  'x12/ZZ_DEMO_ORDER@1',
  grammarSource([x12Doc]),
).compiled;

const edifactDoc: GrammarDocument = parseGrammar(
  readFileSync(fileURLToPath(new URL('./ZZDEMO.edifact.yaml', import.meta.url)), 'utf8'),
  'yaml',
);
export const edifactGrammar: EffectiveGrammar = loadGrammar(
  'edifact/ZZDEMO@1',
  grammarSource([edifactDoc]),
).compiled;

/** ST01 of the invented demo order. */
export const X12_DEMO_SET = 'ZZ1';

/** The invented demo order of the X12 example: one ZZ_DEMO_ORDER transaction set (Q-007). */
export function x12DemoOrder(st02: string): Node {
  return {
    rec: 'TRANSACTION_SET',
    f: {},
    c: [
      { rec: 'ST', f: { ST01: X12_DEMO_SET, ST02: st02 } },
      { rec: 'ZHD', f: { ZHD01: 'DEMO-1', ZHD02: '20261221' } },
      {
        rec: 'ZLN_LOOP',
        f: {},
        c: [
          {
            rec: 'ZLN',
            f: { ZLN01: '1', ZLN02: { 'ZLN02-01': 'SKU', 'ZLN02-02': 'ACME-42' }, ZLN03: '3' },
          },
        ],
      },
      { rec: 'ZTT', f: { ZTT01: '1' } },
      { rec: 'SE', f: {} },
    ],
  };
}

/** The invented demo order of the EDIFACT example, with `reference` in UNH and UNT. */
export function edifactDemoOrder(reference: string): Node {
  const message =
    `UNH+${reference}+ZZDEMO:1:1:ZZ'ZHD+DEMO-1+20261221'ZLN+1+SKU:ACME-42+3'ZTT+1'` +
    `UNT+5+${reference}'`;
  const input = `UNB+UNOC:3+A+B+261221:0000+1'${message}UNZ+1+1'`;
  const parsed = parseEdifactInterchange(Buffer.from(input, 'latin1'), edifactGrammar);
  const doc = parsed.documents[0];
  if (doc === undefined) throw new Error('The demo message did not parse');
  return doc.tree;
}

/** An interchange as text, and the writer's issues. */
export interface Written {
  readonly text: string;
  readonly issues: readonly unknown[];
}

/** The X12 interchange of an example, written by `writeX12Interchange`. */
export function writeX12Example(example: Example): Written {
  const settings = resolvedSettings(example);
  if (settings.editype !== 'x12') throw new Error('Not an X12 example');
  const { run } = example;
  const { date, time } = stamp(run.receivedAt);
  const n = (level: string) => {
    const value = run.numbers[level];
    if (value === undefined) throw new Error(`No ${level} number`);
    return value;
  };
  // GS01 as the envelope stage resolves it, from the demo set's ST01 and the merged settings.
  const functionalId = x12FunctionalId(X12_DEMO_SET, settings.functionalIds);
  if (functionalId === undefined) throw new Error(`No GS01 for ${X12_DEMO_SET}`);
  const written = writeX12Interchange(
    {
      settings,
      test: run.test,
      controlNumber: n('isa'),
      date,
      time,
      groups: [
        {
          functionalId,
          controlNumber: n('gs'),
          documents: [{ tree: x12DemoOrder(n('st')), controlNumber: n('st') }],
        },
      ],
    },
    x12Doc,
  );
  return { text: Buffer.from(written.bytes).toString('latin1'), issues: written.issues };
}

/**
 * The EDIFACT interchange of an example, written by `writeEdifactInterchange`. As in the envelope
 * stage, the test indicator is set when the profile or the document says test, and the date has
 * six digits before syntax version 4.
 */
export function writeEdifactExample(example: Example): Written {
  const settings = resolvedSettings(example);
  if (settings.editype !== 'edifact') throw new Error('Not an EDIFACT example');
  const { run } = example;
  const { date, time } = stamp(run.receivedAt);
  const unb = run.numbers.unb;
  const unh = run.numbers.unh;
  if (unb === undefined || unh === undefined) throw new Error('No unb or unh number');
  const written = writeEdifactInterchange(
    [{ tree: edifactDemoOrder(unh), grammar: edifactGrammar }],
    {
      settings: { ...settings, testIndicator: settings.testIndicator === true || run.test },
      reference: unb,
      date: settings.syntaxVersion === '4' ? date : date.slice(2),
      time,
    },
  );
  return { text: Buffer.from(written.bytes).toString('latin1'), issues: written.issues };
}

const registry = createCodecRegistry();

/** Issues of reading an example's interchange back with its grammar. */
export function readBackIssues(text: string, grammar: EffectiveGrammar): readonly unknown[] {
  return parseDocument(Buffer.from(text, 'latin1'), grammar, { registry }).issues;
}

/** Segment ids of an interchange, split at its segment terminator. */
export function segmentIds(text: string, terminator: string, element: string): string[] {
  return text
    .split(terminator)
    .filter((s) => s !== '')
    .map((s) => (s.startsWith('UNA') ? 'UNA' : (s.split(element)[0] ?? '')));
}
