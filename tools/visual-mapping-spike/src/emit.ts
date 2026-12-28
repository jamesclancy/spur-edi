// Graph to script (WP-710). Prints a MappingGraph as a mapping module the existing compiler,
// sandbox and test bench accept unchanged (Q-747 point 1). The output is deterministic, so
// printing the graph parsed from printed output gives the same text.
import type { Expr, Level, MappingGraph, MessageRef, Step } from './model.ts';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

export function graphToScript(graph: MappingGraph): string {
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
    case 'effect':
      return [`${indent}${expr(s.expr, indent)};`];
    case 'return':
      return [`${indent}return${s.value === null ? '' : ` ${expr(s.value, indent)}`};`];
    case 'continue':
      return [`${indent}continue;`];
    case 'code':
      return [`${indent}${s.text}`];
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

function quote(value: string): string {
  return `'${value.replace(/[\\'\n\r\u2028\u2029]/g, (c) => {
    switch (c) {
      case '\n':
        return '\\n';
      case '\r':
        return '\\r';
      case '\u2028':
        return '\\u2028';
      case '\u2029':
        return '\\u2029';
      default:
        return `\\${c}`;
    }
  })}'`;
}
