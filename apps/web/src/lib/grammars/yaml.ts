// Grammar YAML in the editor (WP-510): parse to the JSON body, and turn schema issues and server
// UserErrors into editor markers on the matching YAML node. Pure, so it runs in tests and the browser.

import { isSpurError } from '@spur/domain';
import { type GrammarIssue, validateGrammar } from '@spur/grammar';
import { isMap, isScalar, isSeq, LineCounter, type Node, parseDocument, stringify } from 'yaml';

export interface EditorMarker {
  /** 1-based, as Monaco counts. */
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  /** JSON Pointer into the grammar body; '' for the whole document. */
  path: string;
  message: string;
}

export interface UserErrorLike {
  field?: readonly string[] | null;
  code: string;
  message: string;
}

/** A grammar body as YAML, for the editor. */
export function toYaml(body: unknown): string {
  return stringify(body, { lineWidth: 0 });
}

const parseOptions = { uniqueKeys: true, prettyErrors: false } as const;

/** The YAML text parsed to the JSON body that `saveGrammarDraft` receives. */
export function parseGrammarYaml(
  text: string,
): { ok: true; value: unknown } | { ok: false; message: string } {
  try {
    const doc = parseDocument(text, parseOptions);
    if (doc.errors.length > 0) return { ok: false, message: doc.errors[0]?.message ?? 'Invalid' };
    return { ok: true, value: doc.toJS({ maxAliasCount: 100 }) };
  } catch (error) {
    return { ok: false, message: String(error) };
  }
}

const unescapeToken = (token: string) => token.replace(/~1/g, '/').replace(/~0/g, '~');

function pointerTokens(pointer: string): string[] {
  return pointer === '' ? [] : pointer.slice(1).split('/').map(unescapeToken);
}

type Range = readonly [number, number];

/** The source range for a JSON Pointer: the deepest map key or sequence item that exists. */
function rangeFor(root: Node | null, tokens: readonly string[]): Range {
  let node: unknown = root;
  let range: Range = [0, 0];
  for (const token of tokens) {
    if (isMap(node)) {
      const pair = node.items.find((p) => isScalar(p.key) && String(p.key.value) === token);
      if (!pair) break;
      const key = pair.key as Node;
      if (key.range) range = [key.range[0], key.range[1]];
      node = pair.value;
      if (isScalar(node) && node.range) range = [range[0], node.range[1]];
    } else if (isSeq(node)) {
      const item = node.items[Number(token)] as Node | undefined;
      if (!item?.range) break;
      range = [item.range[0], item.range[1]];
      node = item;
    } else {
      break;
    }
  }
  return range;
}

function markerAt(lines: LineCounter, range: Range, path: string, message: string): EditorMarker {
  const start = lines.linePos(range[0]);
  let end = lines.linePos(Math.max(range[0], range[1]));
  // A key whose value is a block spans many lines; mark only its first line.
  if (end.line !== start.line) end = { line: start.line, col: start.col + 1_000 };
  return {
    startLine: start.line,
    startColumn: start.col,
    endLine: end.line,
    endColumn: Math.max(end.col, start.col + 1),
    path,
    message,
  };
}

function issueMarkers(text: string, issues: readonly { path: string; message: string }[]) {
  const lines = new LineCounter();
  const doc = parseDocument(text, { ...parseOptions, lineCounter: lines });
  return issues.map((issue) =>
    markerAt(lines, rangeFor(doc.contents, pointerTokens(issue.path)), issue.path, issue.message),
  );
}

/**
 * Markers for YAML syntax errors, or else for every grammar.v1.json issue (REQ-GRM-001). Each
 * message names the schema path, as in `/records/BGM/fields/0/type: must be equal to one of …`.
 */
export function grammarMarkers(text: string): EditorMarker[] {
  const lines = new LineCounter();
  const doc = parseDocument(text, { ...parseOptions, lineCounter: lines });
  if (doc.errors.length > 0) {
    return doc.errors.map((e) => markerAt(lines, [e.pos[0], e.pos[1]], '', e.message));
  }
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 100 });
  } catch (error) {
    return [markerAt(lines, [0, 0], '', String(error))];
  }
  try {
    validateGrammar(value);
    return [];
  } catch (error) {
    if (!isSpurError(error)) throw error;
    const issues = ((error.details as { issues?: GrammarIssue[] } | undefined)?.issues ?? []).map(
      (i) => ({ path: i.path, message: `${i.path || '/'}: ${i.message}` }),
    );
    return issueMarkers(text, issues.length ? issues : [{ path: '', message: error.message }]);
  }
}

/**
 * Markers for the UserErrors `saveGrammarDraft` returned (REQ-API-004). A `field` path under
 * `input.body` points into the YAML; other input fields map to the matching top-level key, and
 * errors without a field mark the first line.
 */
export function userErrorMarkers(text: string, errors: readonly UserErrorLike[]): EditorMarker[] {
  const issues = errors.map((e) => {
    const field = [...(e.field ?? [])];
    if (field[0] === 'input') field.shift();
    if (field[0] === 'body') field.shift();
    const path = field.length ? `/${field.join('/')}` : '';
    return { path, message: `${e.code}: ${e.message}${path ? ` (${path})` : ''}` };
  });
  return issueMarkers(text, issues);
}
