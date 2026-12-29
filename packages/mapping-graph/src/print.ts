// Graph to script (WP-830, from the WP-710 spike). Prints a MappingGraph as a mapping module the
// existing compiler, sandbox and test bench accept unchanged. The output is deterministic, so
// printing the graph parsed from printed output gives the same text. Parentheses are added only
// where the context needs them (`Level` in model.ts). No runtime dependency (Q-970).
import type { Expr, Level, MappingGraph, MessageRef, Step } from './model.ts';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/**
 * A statement that starts with one of these would parse as a block, a declaration or a `let`
 * declaration, so an expression statement starting with one is printed in parentheses.
 */
const STATEMENT_START = /^(?:\{|function\b|class\b|async\s+function\b|let\s*\[)/;

export function printMapping(graph: MappingGraph): string {
  const [inn, ctx] = graph.params;
  return [
    `${graph.preamble}export default defineMapping({`,
    `  from: ${messageRef(graph.from)},`,
    `  to: ${messageRef(graph.to)},`,
    `  map(${inn}, ${ctx}) {`,
    ...block(graph.body, '    '),
    '  },',
    '});',
    '',
  ].join('\n');
}

/** One step as the printer writes it, at no indent (the canvas's step list shows it). */
export const printStep = (s: Step): string => step(s, '').join('\n');

const messageRef = (ref: MessageRef): string =>
  `{ editype: ${quote(ref.editype)}, messageType: ${quote(ref.messageType)} }`;

function block(body: Step[], indent: string): string[] {
  return body.flatMap((s) => step(s, indent));
}

function step(s: Step, indent: string): string[] {
  const note = s.note === undefined ? [] : s.note.split('\n').map((l) => `${indent}${l.trim()}`);
  return [...note, ...statement(s, indent)];
}

function statement(s: Step, indent: string): string[] {
  switch (s.kind) {
    case 'bind':
      return [`${indent}${s.mutable ? 'let' : 'const'} ${s.name} = ${at(s.value, 1, indent)};`];
    case 'loop':
      return [
        `${indent}for (const ${s.item} of ${at(s.over, 1, indent)}) {`,
        ...block(s.body, `${indent}  `),
        `${indent}}`,
      ];
    case 'guard':
      return [
        `${indent}if (${expr(s.when, indent)}) {`,
        ...step(s.stop, `${indent}  `),
        `${indent}}`,
      ];
    case 'effect': {
      const text = expr(s.expr, indent);
      return [`${indent}${STATEMENT_START.test(text) ? `(${text})` : text};`];
    }
    case 'return':
      return [`${indent}return${s.value === null ? '' : ` ${expr(s.value, indent)}`};`];
    case 'continue':
      return [`${indent}continue;`];
    case 'code':
      return [`${indent}${s.text}${s.semicolon ? ';' : ''}`];
  }
}

function expr(e: Expr, indent: string): string {
  switch (e.kind) {
    case 'lit':
      return typeof e.value === 'string' ? quote(e.value) : String(e.value);
    case 'ref':
      return e.path.join('.');
    case 'call': {
      const args = e.args.map((a) => at(a, 1, indent)).join(', ');
      if (e.target === null) return `${e.method}(${args})`;
      return `${at(e.target, 4, indent)}${e.optional ? '?.' : '.'}${e.method}(${args})`;
    }
    case 'object': {
      if (e.fields.length === 0) return '{}';
      const inner = `${indent}  `;
      const fields = e.fields.map(
        (f) =>
          `${inner}${IDENTIFIER.test(f.key) ? f.key : quote(f.key)}: ${at(f.value, 1, inner)},`,
      );
      return `{\n${fields.join('\n')}\n${indent}}`;
    }
    case 'array':
      return `[${e.items.map((i) => at(i, 1, indent)).join(', ')}]`;
    case 'not':
      return `!${at(e.operand, 3, indent)}`;
    case 'template':
      return `\`${e.parts.map((p, i) => (i === 0 ? p : `\${${expr(e.values[i - 1] as Expr, indent)}}${p}`)).join('')}\``;
    case 'binary':
      return `${at(e.left, 3, indent)} ${e.op} ${at(e.right, 3, indent)}`;
    case 'code':
      return e.text;
  }
}

/** The precedence of a printed expression (`Level` in model.ts). */
function levelOf(e: Expr): Level {
  switch (e.kind) {
    case 'code':
      return e.level;
    case 'binary':
      return 2;
    case 'not':
    case 'object':
      return 3;
    case 'lit':
      // `1.toFixed()` does not parse; `(1).toFixed()` does.
      return typeof e.value === 'number' ? 3 : 4;
    default:
      return 4;
  }
}

/**
 * `e` where the grammar needs at least precedence `min`, in parentheses when it binds looser:
 * 4 for a call target, 3 for an operand (so nested binaries are always grouped), 1 for an
 * argument, element, field value, initialiser or loop source.
 */
function at(e: Expr, min: Level, indent: string): string {
  const text = expr(e, indent);
  return levelOf(e) < min ? `(${text})` : text;
}

/**
 * A single-quoted string literal with the same value. Line breaks, other control characters and
 * surrogate halves are escaped, so a lone surrogate survives a UTF-8 round trip of the source.
 */
function quote(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are escaped here
  return `'${value.replace(/[\\'\u0000-\u001f\u007f\u2028\u2029\ud800-\udfff]/g, (c) => {
    switch (c) {
      case '\\':
      case "'":
        return `\\${c}`;
      case '\n':
        return '\\n';
      case '\r':
        return '\\r';
      case '\t':
        return '\\t';
      default:
        return `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  })}'`;
}
