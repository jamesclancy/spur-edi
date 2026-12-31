// WP-908: what the promotion and onboarding pages are checked against, read from the source
// modules (no console or CLI change), and small helpers to pick parts of a guide page.
// The source files are test inputs in tools/docs-site/turbo.json, so a change to them re-runs
// these tests.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Lexer, type Token, type Tokens } from 'marked';

const repoFile = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');

export const CLI_CONFIG_SOURCE = 'apps/cli/src/config/command.ts';
export const FLOW_SOURCE = 'apps/web/src/lib/config/new-from-model.ts';
export const GO_LIVE_SOURCE = 'apps/web/src/lib/go-live.ts';

/** `CONFIG_USAGE` as the CLI prints it: a template literal without interpolation. */
export function readConfigUsage(source = repoFile(CLI_CONFIG_SOURCE)): string {
  const match = /export const CONFIG_USAGE = `([^`]*)`;/.exec(source);
  if (match === null) throw new Error(`${CLI_CONFIG_SOURCE}: no CONFIG_USAGE template literal`);
  const usage = match[1] as string;
  if (usage.includes('${') || usage.includes('\\')) {
    throw new Error(`${CLI_CONFIG_SOURCE}: CONFIG_USAGE is not plain text`);
  }
  return usage;
}

/** The text of one top-level function of a module, from its declaration to its closing brace. */
function functionBody(source: string, name: string, file: string): string {
  const start = source.search(new RegExp(`\\nexport function ${name}\\(|\\nfunction ${name}\\(`));
  if (start < 0) throw new Error(`${file}: no function ${name}`);
  const end = source.indexOf('\n}\n', start);
  return source.slice(start, end < 0 ? undefined : end);
}

const LABEL = /label: (?:'([^']*)'|`([^`]*)`)/g;

/** The step labels of the guided flow, in `planSteps` order; `${...}` parts kept as written. */
export function readFlowStepLabels(source = repoFile(FLOW_SOURCE)): string[] {
  const body = functionBody(source, 'planSteps', FLOW_SOURCE);
  return [...body.matchAll(LABEL)].map((m) => (m[1] ?? m[2]) as string);
}

export interface GoLiveItem {
  key: string;
  label: string;
  /** Every link label the item can show, `${...}` parts kept as written. */
  links: string[];
}

const ITEM_FUNCTIONS = ['channelsItem', 'inboundItem', 'exchangedItem', 'indicatorItem'];
const BASE = /key: '(\w+)' as const, label: '([^']*)'/;
const LINK = /linkLabel: (?:rule \? '([^']*)' : '([^']*)'|'([^']*)'|`([^`]*)`)/g;

/** The four checklist items of WP-829 with their labels and link labels, in checklist order. */
export function goLiveItems(source = repoFile(GO_LIVE_SOURCE)): GoLiveItem[] {
  return ITEM_FUNCTIONS.map((name) => {
    const body = functionBody(source, name, GO_LIVE_SOURCE);
    const base = BASE.exec(body);
    if (base === null) throw new Error(`${GO_LIVE_SOURCE}: ${name} has no key and label`);
    const links = [...body.matchAll(LINK)].flatMap((m) =>
      m.slice(1).filter((x): x is string => x !== undefined),
    );
    return { key: base[1] as string, label: base[2] as string, links: [...new Set(links)] };
  });
}

/**
 * A pattern for a label with `${...}` parts: each part matches any text. `whole` anchors it to
 * the whole string.
 */
export function templatePattern(label: string, whole = false): RegExp {
  const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = label
    .split(/\$\{[^}]*\}/)
    .map(literal)
    .join('.+?');
  return new RegExp(whole ? `^${body}$` : body);
}

/** The tokens under the heading with this text, up to the next heading of the same or a higher level. */
export function section(markdown: string, heading: string): Token[] {
  const tokens = new Lexer().lex(markdown);
  const at = tokens.findIndex(
    (t) => t.type === 'heading' && (t as Tokens.Heading).text === heading,
  );
  if (at < 0) throw new Error(`no heading "${heading}"`);
  const depth = (tokens[at] as Tokens.Heading).depth;
  const rest = tokens.slice(at + 1);
  const end = rest.findIndex((t) => t.type === 'heading' && (t as Tokens.Heading).depth <= depth);
  return end < 0 ? rest : rest.slice(0, end);
}

/** Nested tokens of a token, if it has any. */
const childrenOf = (token: Token): Token[] => {
  if (token.type === 'list') return (token as Tokens.List).items;
  if (token.type === 'table') {
    const table = token as Tokens.Table;
    return [...table.header, ...table.rows.flat()].flatMap((cell) => cell.tokens);
  }
  return 'tokens' in token && Array.isArray(token.tokens) ? token.tokens : [];
};

/** Every token, depth first. */
function walk(tokens: readonly Token[]): Token[] {
  return tokens.flatMap((t) => [t, ...walk(childrenOf(t))]);
}

/** Inline tokens as plain text: code spans without backticks, emphasis without markers. */
function inlineText(tokens: readonly Token[]): string {
  return tokens
    .map((t) => {
      const kids = childrenOf(t);
      if (kids.length > 0) return inlineText(kids);
      if (t.type === 'codespan' || t.type === 'text' || t.type === 'escape') {
        return (t as Tokens.Codespan).text;
      }
      if (t.type === 'br' || t.type === 'space') return ' ';
      return '';
    })
    .join('');
}

/** The section as plain text, whitespace collapsed, code blocks included. */
export function plainText(tokens: readonly Token[]): string {
  return tokens
    .map((t) => {
      if (t.type === 'code') return (t as Tokens.Code).text;
      if (t.type === 'table') {
        const table = t as Tokens.Table;
        return [table.header, ...table.rows]
          .map((row) => row.map((c) => inlineText(c.tokens)).join(' '))
          .join(' ');
      }
      if (t.type === 'list')
        return (t as Tokens.List).items.map((i) => plainText(i.tokens)).join(' ');
      return inlineText(childrenOf(t).length > 0 ? childrenOf(t) : [t]);
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The fenced code blocks of a section, nested ones included. */
export function codeBlocks(tokens: readonly Token[]): { lang: string; text: string }[] {
  return walk(tokens)
    .filter((t): t is Tokens.Code => t.type === 'code')
    .map((t) => ({ lang: t.lang ?? '', text: t.text }));
}

/** One column of the section's first table, as plain text, header row left out. */
export function tableColumn(tokens: readonly Token[], column: number): string[] {
  const table = tokens.find((t): t is Tokens.Table => t.type === 'table');
  if (table === undefined) throw new Error('no table in the section');
  return table.rows.map((row) => inlineText(row[column]?.tokens ?? []).trim());
}

/** The items of the section's first ordered list. */
export function orderedItems(tokens: readonly Token[]): Tokens.ListItem[] {
  const list = tokens.find((t): t is Tokens.List => t.type === 'list' && t.ordered);
  if (list === undefined) throw new Error('no ordered list in the section');
  return list.items;
}

/** The bold text an item starts with. */
export function leadingStrong(item: Tokens.ListItem): string {
  const first = item.tokens[0];
  const inline = first !== undefined && 'tokens' in first ? (first.tokens ?? []) : [];
  const strong = inline[0];
  if (strong?.type !== 'strong') throw new Error(`item does not start with bold text: ${item.raw}`);
  return inlineText((strong as Tokens.Strong).tokens);
}
