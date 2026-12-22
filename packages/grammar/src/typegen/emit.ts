// Grammar-generated TypeScript declarations (REQ-GRM-013, REQ-GRM-018, Q-014, Q-230). Turns
// resolved grammars into one augmentation of `@spur/mapping-sdk`'s frozen `MessageTypes`
// registry. Pure and deterministic: no I/O, no Node built-ins (REQ-CON-002), so the mapping
// studio (WP-511) runs it in the browser.
import { SpurError } from '@spur/domain';
import type { LayerId, ResolvedGrammar } from '../resolve.ts';
import {
  type CodeListSource,
  docOf,
  fieldDoc,
  type Model,
  modelOf,
  type NodeDoc,
  nodeDoc,
  type PathNode,
} from './model.ts';

/**
 * Default cap on one message type's path union, counted in template-literal members: a path of
 * `d` steps expands to `2^d` members (each step bare or with a `[...]` suffix). Every message of
 * the D.96A pack stays under it (the largest, DEBMUL and CREMUL, have about 6,100), and tsc
 * checks the whole pack in one program without TS2590.
 */
export const DEFAULT_MAX_PATH_MEMBERS = 20_000;

/** Default number of code meanings written into one JSDoc block; the lookup returns all. */
export const DEFAULT_MAX_JSDOC_CODES = 25;

export interface TypegenOptions {
  /** Code lists, so JSDoc can list code meanings (REQ-GRM-016, REQ-GRM-018). */
  readonly codeLists?: CodeListSource;
  /** Size guard: see {@link DEFAULT_MAX_PATH_MEMBERS}. */
  readonly maxPathMembers?: number;
  /** See {@link DEFAULT_MAX_JSDOC_CODES}. */
  readonly maxJsDocCodes?: number;
}

/**
 * How a message type's paths were emitted. `full`: every absolute and relative path, each step
 * accepting filters and an index. `relative-depth`: relative paths deeper than `relativeDepth`
 * steps are dropped. `last-step-only`: no relative paths, and only the last step accepts filters
 * and an index. `plain`: no relative paths, no filters or indexes. Each fallback rejects more
 * valid paths but never accepts an unknown one.
 */
export type PathMode = 'full' | 'relative-depth' | 'last-step-only' | 'plain';

interface PathKey {
  readonly key: string;
  readonly depth: number;
  readonly relative: boolean;
  readonly node: PathNode;
}

interface PathPlan {
  readonly mode: PathMode;
  readonly keys: PathKey[];
  readonly members: number;
  readonly relativeDepth?: number;
}

function pathKeys(model: Model): PathKey[] {
  const seen = new Set<string>();
  const out: PathKey[] = [];
  const add = (steps: readonly string[], relative: boolean, node: PathNode) => {
    const key = steps.join('/');
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ key, depth: steps.length, relative, node });
  };
  for (const node of model.nodes) add(node.steps, false, node);
  for (const node of model.nodes) {
    for (let i = 1; i < node.steps.length; i += 1) add(node.steps.slice(i), true, node);
  }
  return out;
}

const fullMembers = (keys: readonly PathKey[]): number =>
  keys.reduce((sum, k) => sum + 2 ** k.depth, 0);

/** The size guard: the richest path mode whose union fits under `max` members. */
function planPaths(model: Model, max: number): PathPlan {
  const all = pathKeys(model);
  const members = fullMembers(all);
  if (members <= max) return { mode: 'full', keys: all, members };
  const deepest = Math.max(...all.filter((k) => k.relative).map((k) => k.depth), 1);
  for (let depth = deepest - 1; depth >= 1; depth -= 1) {
    const keys = all.filter((k) => !k.relative || k.depth <= depth);
    const count = fullMembers(keys);
    if (count <= max) return { mode: 'relative-depth', keys, members: count, relativeDepth: depth };
  }
  const absolute = all.filter((k) => !k.relative);
  if (absolute.length * 2 <= max) {
    return { mode: 'last-step-only', keys: absolute, members: absolute.length * 2 };
  }
  return { mode: 'plain', keys: absolute, members: absolute.length };
}

/** Text safe inside a JSDoc block: no comment terminator, no line read as a tag. */
const safe = (text: string): string[] =>
  text
    .replaceAll('*/', '*\\/')
    .split(/\r?\n/)
    .map((line) => (line.trimStart().startsWith('@') ? `\\${line.trimStart()}` : line));

function docLines(doc: NodeDoc, base: LayerId, maxCodes: number): string[] {
  const from = (key: keyof NodeDoc['layers']): string => {
    const layer = doc.layers[key];
    return layer === undefined || layer === base ? '' : ` (from layer ${layer})`;
  };
  const lines: string[] = [];
  const para = (text: string[]) => {
    if (lines.length > 0) lines.push('');
    lines.push(...text);
  };
  if (doc.title !== undefined) para(safe(`**${doc.title}**${from('title')}`));
  if (doc.description !== undefined) para(safe(`${doc.description}${from('description')}`));
  const facts: string[] = [];
  if (doc.usage !== undefined) facts.push(...safe(`Usage: ${doc.usage}${from('usage')}`));
  if (doc.example !== undefined) facts.push(...safe(`Example: ${doc.example}${from('example')}`));
  if (doc.notes !== undefined) facts.push(...safe(`Notes: ${doc.notes}${from('notes')}`));
  if (facts.length > 0) para(facts);
  if (doc.codeList !== undefined && doc.codes.length > 0) {
    const shown = doc.codes.slice(0, maxCodes).flatMap((c) => safe(`- ${c.code}: ${c.meaning}`));
    const more = doc.codes.length - Math.min(doc.codes.length, maxCodes);
    para([`Codes (${doc.codeList}):`, ...shown, ...(more > 0 ? [`- and ${more} more`] : [])]);
  }
  if (doc.deprecated !== undefined) para(safe(`@deprecated ${doc.deprecated}`).map(unescapeTag));
  for (const link of doc.seeAlso ?? []) lines.push(...safe(`@see ${link}`).map(unescapeTag));
  return lines;
}

/** Re-allows the one tag a line was built to carry. */
const unescapeTag = (line: string, i: number): string =>
  i === 0 ? line.replace(/^\\@/, '@') : line;

function jsDoc(lines: readonly string[], indent: string): string {
  if (lines.length === 0) return '';
  const body = lines.map((l) => (l === '' ? `${indent} *` : `${indent} * ${l}`)).join('\n');
  return `${indent}/**\n${body}\n${indent} */\n`;
}

const quote = (key: string): string => JSON.stringify(key);

function identifier(messageType: string, used: Set<string>): string {
  let id = messageType.replace(/[^A-Za-z0-9_]/g, '_');
  if (/^[0-9]/.test(id)) id = `M_${id}`;
  let unique = id;
  for (let n = 2; used.has(unique); n += 1) unique = `${id}_${n}`;
  used.add(unique);
  return unique;
}

interface Emitted {
  readonly header: string;
  readonly body: string;
  readonly entry: string;
}

function emitMessage(
  resolved: ResolvedGrammar,
  id: string,
  options: Required<Pick<TypegenOptions, 'maxPathMembers' | 'maxJsDocCodes'>> & TypegenOptions,
): Emitted {
  const model = modelOf(resolved);
  const base = resolved.layers[0] as LayerId;
  const messageType = resolved.grammar.messageType;
  const plan = planPaths(model, options.maxPathMembers);
  const pathMembers = plan.keys.map((k) => {
    const doc = docLines(nodeDoc(model, k.node, k.key), base, options.maxJsDocCodes);
    return `${jsDoc(doc, '  ')}  ${quote(k.key)}: unknown;\n`;
  });

  const byAddress = new Map<string, typeof model.fields>();
  for (const entry of model.fields) {
    byAddress.set(entry.address, [...(byAddress.get(entry.address) ?? []), entry]);
  }
  const repeats = [
    ...new Set(model.fields.flatMap((f) => (f.repeatId === undefined ? [] : [f.repeatId]))),
  ];
  const fieldMembers = [...byAddress].map(([address, entries]) => {
    const groups = new Map<string, string[]>();
    for (const entry of entries) {
      const text = docLines(fieldDoc(model, entry, options.codeLists), base, options.maxJsDocCodes);
      const key = text.join('\n');
      if (!groups.has(key)) groups.set(key, []);
      const records = groups.get(key) as string[];
      if (!records.includes(entry.record)) records.push(entry.record);
    }
    const lines =
      groups.size === 1
        ? (groups.keys().next().value as string) === ''
          ? []
          : (groups.keys().next().value as string).split('\n')
        : [...groups].flatMap(([text, records], i) => [
            ...(i > 0 ? [''] : []),
            `In ${records.join(', ')}:`,
            ...(text === '' ? [] : ['', ...text.split('\n')]),
          ]);
    return `${jsDoc(lines, '  ')}  ${quote(address)}: unknown;\n`;
  });

  const pathsType = {
    full: 'SpurPath',
    'relative-depth': 'SpurPath',
    'last-step-only': 'SpurLastStep',
    plain: 'SpurPlain',
  }[plan.mode];
  const repeatType = repeats.length === 0 ? 'never' : repeats.map(quote).join(' | ');
  const note =
    plan.mode === 'full'
      ? ''
      : plan.mode === 'relative-depth'
        ? `; size guard: relative paths deeper than ${plan.relativeDepth} steps dropped`
        : plan.mode === 'last-step-only'
          ? '; size guard: no relative paths, filters and indexes on the last step only'
          : '; size guard: no relative paths, no filters or indexes';
  const header = `//   ${messageType}: ${plan.keys.length} paths (${plan.members} union members, mode ${plan.mode}), ${byAddress.size} fields${note}\n`;
  const body =
    `/** Paths of ${messageType}, documented (REQ-GRM-018). */\n` +
    `interface ${id}_Paths {\n${pathMembers.join('')}}\n\n` +
    `/** Field addresses of ${messageType}, documented (REQ-GRM-018). */\n` +
    `interface ${id}_Fields {\n${fieldMembers.join('')}}\n`;
  const grammarDoc = docLines(
    docOf(model, [{ def: resolved.grammar, provKey: 'grammar' }]),
    base,
    options.maxJsDocCodes,
  );
  const entry =
    `${jsDoc(grammarDoc, '    ')}    ${quote(messageType)}: {\n` +
    `      paths: ${pathsType}<keyof ${id}_Paths & string>;\n` +
    `      fields: SpurField<keyof ${id}_Fields & string, ${repeatType}>;\n` +
    '    };\n';
  return { header, body, entry };
}

const PRELUDE = `export {};

/**
 * One path step: bare, or with filters and an index (\`LIN[1082=10]\`, \`SG2[last]\`). The
 * bracket text is not checked; the runtime validates filters (one pattern per step keeps the
 * union at 2^depth members instead of a cross product of every field).
 */
type SpurStep<S extends string> = S | \`\${S}[\${string}]\`;
/** Every step of a path may carry filters and an index. */
type SpurPath<P extends string> = P extends \`\${infer H}/\${infer T}\`
  ? \`\${SpurStep<H>}/\${SpurPath<T>}\`
  : SpurStep<P>;
/** Size-guard fallback: only the last step may carry filters and an index. */
type SpurLastStep<P extends string> = SpurStep<P>;
/** Size-guard fallback: paths exactly as listed. */
type SpurPlain<P extends string> = P;
/** Field addresses, plus the indexed forms of repeating fields (\`C516[1].5025\`). */
type SpurField<F extends string, R extends string> =
  | F
  | (F extends \`\${infer C extends R}.\${infer S}\`
      ? \`\${C}[\${number}].\${S}\`
      : F extends R
        ? \`\${F}[\${number}]\`
        : never);
`;

/**
 * Generates declaration text for `grammars`: documented path and field interfaces per message
 * type, and one `declare module '@spur/mapping-sdk'` block that adds each message type to
 * `MessageTypes`, keyed by `messageType` (REQ-GRM-013, Q-014). The same input gives
 * byte-identical text. Throws SpurError GRAMMAR_INVALID when two grammars share a message type.
 */
export function generateMessageTypes(
  grammars: readonly ResolvedGrammar[],
  options: TypegenOptions = {},
): string {
  const sorted = [...grammars].sort((a, b) => {
    const x = `${a.grammar.messageType}\u0000${a.grammar.editype}`;
    const y = `${b.grammar.messageType}\u0000${b.grammar.editype}`;
    return x < y ? -1 : x > y ? 1 : 0;
  });
  sorted.forEach((g, i) => {
    if (i > 0 && sorted[i - 1]?.grammar.messageType === g.grammar.messageType) {
      throw new SpurError('GRAMMAR_INVALID', `Message type ${g.grammar.messageType} given twice`, {
        details: { messageType: g.grammar.messageType },
      });
    }
  });
  const used = new Set(['SpurStep', 'SpurPath', 'SpurLastStep', 'SpurPlain', 'SpurField']);
  const full = {
    ...options,
    maxPathMembers: options.maxPathMembers ?? DEFAULT_MAX_PATH_MEMBERS,
    maxJsDocCodes: options.maxJsDocCodes ?? DEFAULT_MAX_JSDOC_CODES,
  };
  const emitted = sorted.map((g) => {
    const layers = g.layers.join(', ');
    const e = emitMessage(g, identifier(g.grammar.messageType, used), full);
    return { ...e, header: `${e.header}//     layers: ${layers}\n` };
  });
  return (
    '// Generated by @spur/grammar typegen (WP-206) from grammars. Do not edit.\n' +
    '// Augments @spur/mapping-sdk MessageTypes (REQ-GRM-013, Q-014). Message types:\n' +
    emitted.map((e) => e.header).join('') +
    '\n' +
    PRELUDE +
    emitted.map((e) => `\n${e.body}`).join('') +
    "\ndeclare module '@spur/mapping-sdk' {\n  interface MessageTypes {\n" +
    emitted.map((e) => e.entry).join('') +
    '  }\n}\n'
  );
}
