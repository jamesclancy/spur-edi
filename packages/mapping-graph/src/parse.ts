// Script to graph (WP-830, from the WP-710 spike). Parses a mapping module with the TypeScript
// compiler API and turns the body of `map` into steps and expressions. Shapes the graph has no
// node for stay verbatim code. Parentheses are dropped only where the printer's precedence rules
// put them back; where they change meaning they stay in the code text. This is the only module
// that imports `typescript`: apps/web loads it in a lazily loaded worker (Q-970).
import ts from 'typescript';
import { findLayoutBlock, isLayoutMarker, positionsText } from './layout.ts';
import {
  type BinaryOp,
  type BlockLayout,
  type Expr,
  hashSource,
  type Level,
  type MappingGraph,
  type MessageRef,
  type ParseFailure,
  type Step,
  type StepLayout,
} from './model.ts';
import { spell } from './print.ts';

const BINARY: Partial<Record<ts.SyntaxKind, BinaryOp>> = {
  [ts.SyntaxKind.BarBarToken]: '||',
  [ts.SyntaxKind.AmpersandAmpersandToken]: '&&',
  [ts.SyntaxKind.QuestionQuestionToken]: '??',
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: '===',
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: '!==',
  [ts.SyntaxKind.PlusToken]: '+',
};

class NotVisual extends Error {
  readonly node: ts.Node | undefined;
  constructor(message: string, node?: ts.Node) {
    super(message);
    this.node = node;
  }
}

/** Parses a mapping script into its graph, or says why it has none. Evaluates nothing. */
export function parseMapping(source: string): MappingGraph | ParseFailure {
  const syntax = syntaxError(source);
  if (syntax) return syntax;
  const file = ts.createSourceFile('mapping.ts', source, ts.ScriptTarget.ES2023, true);
  const mixed = mixedNullish(file);
  if (mixed) return mixed;
  try {
    return graph(source, file);
  } catch (error) {
    if (!(error instanceof NotVisual)) throw error;
    const node = error.node;
    return {
      kind: 'failure',
      reason: error.message,
      ...(node ? { span: { start: node.getStart(file), end: node.getEnd() } } : {}),
    };
  }
}

/** The first syntax error, from the parser's own diagnostics (no type checking). */
function syntaxError(source: string): ParseFailure | null {
  const { diagnostics = [] } = ts.transpileModule(source, {
    fileName: 'mapping.ts',
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
  });
  const first = diagnostics[0];
  if (!first) return null;
  const reason = `syntax error: ${ts.flattenDiagnosticMessageText(first.messageText, ' ')}`;
  const start = first.start ?? 0;
  return { kind: 'failure', reason, span: { start, end: start + (first.length ?? 0) } };
}

const LOGICAL = new Set([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken]);
const NULLISH = new Set([ts.SyntaxKind.QuestionQuestionToken]);

/**
 * `a ?? b || c` is a JavaScript syntax error that the TypeScript parser accepts (only its checker
 * reports it). The printer would group it into a valid `(a ?? b) || c`, so it is refused.
 */
function mixedNullish(file: ts.SourceFile): ParseFailure | null {
  const operand = (e: ts.Expression, ops: Set<ts.SyntaxKind>) =>
    ts.isBinaryExpression(e) && ops.has(e.operatorToken.kind);
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      const other = NULLISH.has(op) ? LOGICAL : LOGICAL.has(op) ? NULLISH : null;
      if (other && (operand(node.left, other) || operand(node.right, other))) {
        found = node;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!found) return null;
  return {
    kind: 'failure',
    reason: 'syntax error: `??` cannot be mixed with `||` or `&&` without parentheses',
    span: { start: found.getStart(file), end: found.getEnd() },
  };
}

function graph(source: string, file: ts.SourceFile): MappingGraph {
  const exported = file.statements.find(ts.isExportAssignment);
  const call = exported?.expression;
  if (
    !exported ||
    exported.isExportEquals ||
    !call ||
    !ts.isCallExpression(call) ||
    call.typeArguments ||
    call.expression.getText(file) !== 'defineMapping' ||
    call.arguments.length !== 1 ||
    file.statements.indexOf(exported) !== file.statements.length - 1
  ) {
    throw new NotVisual('the module must end with `export default defineMapping({ ... })`');
  }
  const def = call.arguments[0];
  if (!def || !ts.isObjectLiteralExpression(def)) {
    throw new NotVisual('defineMapping needs an object literal', call);
  }
  // Anything besides from, to and map would be lost on printing, so it is refused.
  const names = def.properties.map((p) => (p.name && ts.isIdentifier(p.name) ? p.name.text : ''));
  if (names.length !== 3 || !['from', 'to', 'map'].every((n) => names.includes(n))) {
    throw new NotVisual('defineMapping must declare exactly `from`, `to` and `map`', def);
  }
  const prop = (name: string) =>
    def.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === name);
  const map = prop('map');
  if (
    !map ||
    !ts.isMethodDeclaration(map) ||
    !map.body ||
    map.modifiers ||
    map.asteriskToken ||
    map.questionToken ||
    map.typeParameters ||
    map.type ||
    map.parameters.length !== 2
  ) {
    throw new NotVisual('defineMapping must declare `map(inn, ctx) { ... }` as a method', map);
  }
  const [inn, ctx] = map.parameters.map((p) => p.getText(file)) as [string, string];
  const body = blockLayout(map.body, file);
  // WP-924: the layout block after the export; one that cannot be used is a warning, never an error.
  const found = findLayoutBlock(source, exported.getEnd(), layoutMarkers(file));
  return {
    kind: 'mapping',
    preamble: source.slice(0, exported.getStart(file)),
    from: messageRef(prop('from')),
    to: messageRef(prop('to')),
    params: [inn, ctx],
    body: steps(map.body.statements, file, body.open),
    layout: {
      start: exported.getStart(file),
      body,
      length: source.length,
      hash: hashSource(source),
      ...(found.block ? { block: found.block } : {}),
      ...(found.positions ? { positions: positionsText(found.positions) } : {}),
    },
    ...(found.positions ? { positions: found.positions } : {}),
    ...(found.warning ? { layoutWarning: found.warning } : {}),
  };
}

/**
 * Every block comment marked `spur-layout`, in source order (WP-924). Comments sit in the trivia
 * between tokens, so the leading and trailing comments of every token, the end of file included,
 * are all of them; text in strings, templates and regular expressions is never taken for one.
 */
function layoutMarkers(file: ts.SourceFile): Array<{ start: number; end: number }> {
  const text = file.text;
  const found = new Map<number, number>();
  const visit = (node: ts.Node): void => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
      return;
    const children = node.getChildren(file);
    if (children.length > 0) {
      for (const child of children) visit(child);
      return;
    }
    const ranges = [
      ...(ts.getLeadingCommentRanges(text, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(text, node.end) ?? []),
    ];
    for (const r of ranges) {
      if (
        r.kind === ts.SyntaxKind.MultiLineCommentTrivia &&
        isLayoutMarker(text.slice(r.pos, r.end))
      ) {
        found.set(r.pos, r.end);
      }
    }
  };
  visit(file);
  return [...found].sort(([a], [b]) => a - b).map(([start, end]) => ({ start, end }));
}

/** The end of the comments on the same line after `pos`, or `pos` (WP-831). */
function lineEnd(file: ts.SourceFile, pos: number): number {
  return ts.getTrailingCommentRanges(file.text, pos)?.at(-1)?.end ?? pos;
}

/** Where a block's lines are: after its `{` line, after its last statement's, and its `}`. */
function blockLayout(block: ts.Block, file: ts.SourceFile): BlockLayout {
  const open = lineEnd(file, block.getStart(file) + 1);
  const last = block.statements.at(-1);
  return { open, tail: last ? lineEnd(file, last.getEnd()) : open, close: block.getEnd() - 1 };
}

function messageRef(node: ts.ObjectLiteralElementLike | undefined): MessageRef {
  const literal =
    node && ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.initializer)
      ? node.initializer
      : null;
  const out: Record<string, string> = {};
  for (const p of literal?.properties ?? []) {
    if (
      ts.isPropertyAssignment(p) &&
      ts.isIdentifier(p.name) &&
      ts.isStringLiteral(p.initializer)
    ) {
      out[p.name.text] = p.initializer.text;
    }
  }
  if (
    literal?.properties.length !== 2 ||
    out.editype === undefined ||
    out.messageType === undefined
  ) {
    throw new NotVisual('`from` and `to` must be `{ editype: "…", messageType: "…" }`', node);
  }
  return { editype: out.editype, messageType: out.messageType };
}

/** A statement start that may continue the previous line instead of starting a new statement. */
const CONTINUES = /^[([`+\-/]/;

/** The steps of a block's statements; `open` is where the first one's leading text begins. */
function steps(list: readonly ts.Statement[], file: ts.SourceFile, open: number): Step[] {
  list.forEach((s, i) => {
    const next = list[i + 1];
    // `v = v++` then `[0].join()`: the TypeScript parser inserts a `;` there, esbuild reads
    // `v++[0].join()`. The printer writes the `;`, which would change what esbuild runs.
    if (next && needsTerminator(s) && !s.getText(file).endsWith(';')) {
      if (CONTINUES.test(next.getText(file))) {
        throw new NotVisual(
          'a statement ends without `;` before a line starting with `(`, `[`, `` ` ``, `+`, `-` or `/`; add the `;`',
          next,
        );
      }
    }
  });
  let lead = open;
  return list.map((s) => {
    const located = locate(step(s, file), s, file, lead);
    lead = located.layout?.trail ?? lead;
    return located;
  });
}

/**
 * Adds the statement's span, the comments written above it, and its layout: the text from `lead`
 * (the end of the previous line's statement and comments) to the end of its own line (WP-831).
 */
function locate(value: Step, node: ts.Statement, file: ts.SourceFile, lead: number): Step {
  const text = file.text;
  const span = { start: node.getStart(file), end: node.getEnd() };
  const layout: StepLayout = { lead, ...span, trail: lineEnd(file, span.end) };
  if (needsTerminator(node) && !node.getText(file).endsWith(';')) layout.asi = true;
  if (value.kind === 'loop' && ts.isForOfStatement(node) && ts.isBlock(node.statement)) {
    layout.head = blockLayout(node.statement, file);
  }
  const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
  if (ranges.length === 0) return { ...value, span, layout };
  const note = ranges.map((r) => text.slice(r.pos, r.end)).join('\n');
  return { ...value, note, span, layout };
}

/** Statements that end with `;`, written or inserted automatically. */
const TERMINATED = new Set([
  ts.SyntaxKind.VariableStatement,
  ts.SyntaxKind.ExpressionStatement,
  ts.SyntaxKind.ReturnStatement,
  ts.SyntaxKind.ThrowStatement,
  ts.SyntaxKind.BreakStatement,
  ts.SyntaxKind.ContinueStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.DebuggerStatement,
  ts.SyntaxKind.TypeAliasDeclaration,
]);

/**
 * True when the statement's text ends with a statement that needs `;`: the statement itself, or
 * the last body of a block-less `if`, `else`, loop or label (`if (c) v = 2`).
 */
function needsTerminator(node: ts.Statement): boolean {
  let at = node;
  for (;;) {
    if (ts.isIfStatement(at)) at = at.elseStatement ?? at.thenStatement;
    else if (
      ts.isForStatement(at) ||
      ts.isForInStatement(at) ||
      ts.isForOfStatement(at) ||
      ts.isWhileStatement(at) ||
      ts.isWithStatement(at) ||
      ts.isLabeledStatement(at)
    ) {
      at = at.statement;
    } else return TERMINATED.has(at.kind);
  }
}

function codeStep(node: ts.Statement, file: ts.SourceFile): Step {
  const text = node.getText(file);
  const semicolon = needsTerminator(node) && !text.endsWith(';');
  return semicolon ? { kind: 'code', text, semicolon } : { kind: 'code', text };
}

function step(node: ts.Statement, file: ts.SourceFile): Step {
  if (ts.isVariableStatement(node)) {
    const list = node.declarationList;
    const decl = list.declarations[0];
    const constant = (list.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;
    const mutable = (list.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Let;
    if (list.declarations.length !== 1 || !decl || !ts.isIdentifier(decl.name)) {
      return codeStep(node, file);
    }
    if (decl.type || decl.exclamationToken || !decl.initializer || node.modifiers) {
      return codeStep(node, file);
    }
    if (!constant && !mutable) return codeStep(node, file);
    return { kind: 'bind', name: decl.name.text, mutable, value: expr(decl.initializer, file) };
  }
  if (ts.isForOfStatement(node) && !node.awaitModifier && ts.isBlock(node.statement)) {
    const init = node.initializer;
    if (
      !ts.isVariableDeclarationList(init) ||
      (init.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const
    ) {
      return codeStep(node, file);
    }
    const decl = init.declarations[0];
    if (init.declarations.length !== 1 || !decl || !ts.isIdentifier(decl.name) || decl.type) {
      return codeStep(node, file);
    }
    return {
      kind: 'loop',
      item: decl.name.text,
      over: expr(node.expression, file),
      body: steps(node.statement.statements, file, blockLayout(node.statement, file).open),
    };
  }
  if (ts.isIfStatement(node) && !node.elseStatement) {
    let then = node.thenStatement;
    if (ts.isBlock(then)) {
      if (then.statements.length !== 1) return codeStep(node, file);
      then = then.statements[0] as ts.Statement;
    }
    if (!ts.isReturnStatement(then) && !ts.isContinueStatement(then)) return codeStep(node, file);
    return { kind: 'guard', when: expr(node.expression, file), stop: step(then, file) };
  }
  if (ts.isContinueStatement(node) && !node.label) return { kind: 'continue' };
  if (ts.isReturnStatement(node)) {
    return { kind: 'return', value: node.expression ? expr(node.expression, file) : null };
  }
  if (ts.isExpressionStatement(node)) {
    const value = expr(node.expression, file);
    return value.kind === 'call' ? { kind: 'effect', expr: value } : codeStep(node, file);
  }
  return codeStep(node, file);
}

function expr(node: ts.Expression, file: ts.SourceFile): Expr {
  const code: Expr = { kind: 'code', text: node.getText(file), level: levelOf(node) };
  if (ts.isParenthesizedExpression(node)) {
    // `(a?.b).c` and `(a?.b!).c` end the chain where `a?.b.c` does not, and `f((x, y))` passes
    // one argument: those parentheses are behaviour, so they stay in the code text.
    const inner = node.expression;
    const comma =
      ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.CommaToken;
    return openChain(inner) || comma ? code : expr(inner, file);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return literal(node.text, node, file);
  }
  if (ts.isTemplateExpression(node)) {
    return {
      kind: 'template',
      parts: [node.head.rawText ?? '', ...node.templateSpans.map((t) => t.literal.rawText ?? '')],
      values: node.templateSpans.map((t) => expr(t.expression, file)),
    };
  }
  if (ts.isNumericLiteral(node)) {
    // `1e999` is Infinity, which prints as an identifier a script may shadow.
    const value = Number(node.text);
    return Number.isFinite(value) ? literal(value, node, file) : code;
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { kind: 'lit', value: true };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { kind: 'lit', value: false };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { kind: 'lit', value: null };
  const path = refPath(node);
  if (path) return { kind: 'ref', path };
  if (ts.isCallExpression(node) && !node.typeArguments && !node.questionDotToken) {
    // A spread argument becomes a code expression, printed back as written.
    const args = node.arguments.map((a) => expr(a, file));
    const callee = node.expression;
    if (ts.isIdentifier(callee)) {
      return { kind: 'call', target: null, method: callee.text, optional: false, args };
    }
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) {
      return {
        kind: 'call',
        target: expr(callee.expression, file),
        method: callee.name.text,
        optional: callee.questionDotToken !== undefined,
        args,
      };
    }
    return code;
  }
  if (ts.isObjectLiteralExpression(node)) {
    const fields: Array<{ key: string; value: Expr }> = [];
    for (const p of node.properties) {
      if (!ts.isPropertyAssignment(p)) return code;
      if (!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name)) return code;
      fields.push({ key: p.name.text, value: expr(p.initializer, file) });
    }
    return { kind: 'object', fields };
  }
  if (ts.isArrayLiteralExpression(node)) {
    // A hole would print as `[a, ]` for `[a, , ]`, one element shorter.
    if (node.elements.some((e) => ts.isSpreadElement(e) || ts.isOmittedExpression(e))) return code;
    return { kind: 'array', items: node.elements.map((e) => expr(e, file)) };
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return { kind: 'not', operand: expr(node.operand, file) };
  }
  if (ts.isBinaryExpression(node)) {
    const op = BINARY[node.operatorToken.kind];
    if (op) {
      return { kind: 'binary', op, left: expr(node.left, file), right: expr(node.right, file) };
    }
  }
  return code;
}

/** A literal, with its source spelling when the printer would spell it differently (WP-831). */
function literal(value: string | number, node: ts.Expression, file: ts.SourceFile): Expr {
  const raw = node.getText(file);
  return raw === spell(value) ? { kind: 'lit', value } : { kind: 'lit', value, raw };
}

/**
 * True when `node` continues an optional chain (`a?.b`, `a?.b.c()`, `a?.b!`, `a?.[0]`), so that a
 * following `.x` would join the chain unless parentheses end it.
 */
function openChain(node: ts.Expression): boolean {
  let at: ts.Expression = node;
  for (;;) {
    if (
      (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at)) &&
      at.questionDotToken
    ) {
      return true;
    }
    if (ts.isCallExpression(at) && at.questionDotToken) return true;
    if (
      ts.isPropertyAccessExpression(at) ||
      ts.isElementAccessExpression(at) ||
      ts.isCallExpression(at) ||
      ts.isNonNullExpression(at)
    ) {
      at = at.expression;
      continue;
    }
    return false;
  }
}

/** The precedence of an expression the graph keeps as code (`Level` in model.ts). */
function levelOf(node: ts.Expression): Level {
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.CommaToken) return 0;
    const assignment = op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment;
    return assignment ? 1 : 2;
  }
  if (
    ts.isConditionalExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isYieldExpression(node) ||
    ts.isSpreadElement(node)
  ) {
    return 1;
  }
  if (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isExpressionWithTypeArguments(node)
  ) {
    return 2;
  }
  if (
    ts.isPrefixUnaryExpression(node) ||
    ts.isPostfixUnaryExpression(node) ||
    ts.isTypeOfExpression(node) ||
    ts.isVoidExpression(node) ||
    ts.isDeleteExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    // Legal as operands, but `{…}.x` or `function…` at the start of a statement is not.
    ts.isObjectLiteralExpression(node) ||
    ts.isFunctionExpression(node) ||
    ts.isClassExpression(node) ||
    ts.isNumericLiteral(node) ||
    // `new Date.x()` is `new (Date.x)()`, so `(new Date).x()` keeps its parentheses.
    (ts.isNewExpression(node) && node.arguments === undefined)
  ) {
    return 3;
  }
  return 4;
}

function refPath(node: ts.Expression): string[] | null {
  if (ts.isIdentifier(node)) return [node.text];
  if (ts.isPropertyAccessExpression(node) && !node.questionDotToken && ts.isIdentifier(node.name)) {
    const head = refPath(node.expression);
    return head ? [...head, node.name.text] : null;
  }
  return null;
}
