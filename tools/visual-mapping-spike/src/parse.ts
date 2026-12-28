// Script to graph (WP-710). Parses a mapping module with the TypeScript compiler API and turns the
// body of `map` into steps and expressions. Shapes the graph has no node for are kept as verbatim
// code steps or expressions. Parentheses are dropped only where precedence makes them redundant,
// which the printer restores; around an optional chain or a comma expression they change meaning,
// so they stay in the code text.
import ts from 'typescript';
import type { BinaryOp, Expr, Level, MappingGraph, MessageRef, Step } from './model.ts';

const BINARY: Partial<Record<ts.SyntaxKind, BinaryOp>> = {
  [ts.SyntaxKind.BarBarToken]: '||',
  [ts.SyntaxKind.AmpersandAmpersandToken]: '&&',
  [ts.SyntaxKind.QuestionQuestionToken]: '??',
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: '===',
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: '!==',
  [ts.SyntaxKind.PlusToken]: '+',
};

class NotVisual extends Error {}

export function scriptToGraph(source: string): MappingGraph {
  const file = ts.createSourceFile('mapping.ts', source, ts.ScriptTarget.ES2023, true);
  const exported = file.statements.find(ts.isExportAssignment);
  const call = exported?.expression;
  if (
    !exported ||
    !call ||
    !ts.isCallExpression(call) ||
    call.expression.getText(file) !== 'defineMapping' ||
    file.statements.indexOf(exported) !== file.statements.length - 1
  ) {
    throw new NotVisual('the module must end with `export default defineMapping({ ... })`');
  }
  const def = call.arguments[0];
  if (!def || !ts.isObjectLiteralExpression(def))
    throw new NotVisual('defineMapping needs an object');
  const prop = (name: string) =>
    def.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === name);
  const map = prop('map');
  if (!map || !ts.isMethodDeclaration(map) || !map.body || map.parameters.length !== 2) {
    throw new NotVisual('defineMapping must declare `map(inn, ctx) { ... }` as a method');
  }
  const [inn, ctx] = map.parameters.map((p) => p.name.getText(file)) as [string, string];
  return {
    preamble: source.slice(0, exported.getStart(file)),
    from: messageRef(prop('from'), file),
    to: messageRef(prop('to'), file),
    params: [inn, ctx],
    body: steps(map.body.statements, file),
  };
}

function messageRef(
  node: ts.ObjectLiteralElementLike | undefined,
  file: ts.SourceFile,
): MessageRef {
  if (!node || !ts.isPropertyAssignment(node) || !ts.isObjectLiteralExpression(node.initializer)) {
    throw new NotVisual('defineMapping needs literal `from` and `to`');
  }
  const out: Record<string, string> = {};
  for (const p of node.initializer.properties) {
    if (ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer)) {
      out[p.name.getText(file)] = p.initializer.text;
    }
  }
  return { editype: out.editype ?? '', messageType: out.messageType ?? '' };
}

function steps(list: ts.NodeArray<ts.Statement> | readonly ts.Statement[], file: ts.SourceFile) {
  return list.map((s) => withNote(step(s, file), s, file));
}

function withNote(value: Step, node: ts.Node, file: ts.SourceFile): Step {
  const ranges = ts.getLeadingCommentRanges(file.text, node.getFullStart()) ?? [];
  if (ranges.length === 0) return value;
  const note = ranges.map((r) => file.text.slice(r.pos, r.end)).join('\n');
  return { ...value, note };
}

function step(node: ts.Statement, file: ts.SourceFile): Step {
  const code: Step = { kind: 'code', text: node.getText(file) };
  if (ts.isVariableStatement(node)) {
    const list = node.declarationList;
    const decl = list.declarations[0];
    if (list.declarations.length !== 1 || !decl || !ts.isIdentifier(decl.name)) return code;
    if (decl.type || !decl.initializer) return code;
    const mutable = (list.flags & ts.NodeFlags.Const) === 0;
    if (mutable && (list.flags & ts.NodeFlags.Let) === 0) return code;
    return { kind: 'bind', name: decl.name.text, mutable, value: expr(decl.initializer, file) };
  }
  if (ts.isForOfStatement(node) && !node.awaitModifier && ts.isBlock(node.statement)) {
    const init = node.initializer;
    if (!ts.isVariableDeclarationList(init) || (init.flags & ts.NodeFlags.Const) === 0) return code;
    const decl = init.declarations[0];
    if (init.declarations.length !== 1 || !decl || !ts.isIdentifier(decl.name)) return code;
    return {
      kind: 'loop',
      item: decl.name.text,
      over: expr(node.expression, file),
      body: steps(node.statement.statements, file),
    };
  }
  if (ts.isIfStatement(node) && !node.elseStatement) {
    let then = node.thenStatement;
    if (ts.isBlock(then)) {
      if (then.statements.length !== 1) return code;
      then = then.statements[0] as ts.Statement;
    }
    if (!ts.isReturnStatement(then) && !ts.isContinueStatement(then)) return code;
    return { kind: 'guard', when: expr(node.expression, file), stop: step(then, file) };
  }
  if (ts.isContinueStatement(node) && !node.label) return { kind: 'continue' };
  if (ts.isReturnStatement(node)) {
    return { kind: 'return', value: node.expression ? expr(node.expression, file) : null };
  }
  if (ts.isExpressionStatement(node)) {
    const value = expr(node.expression, file);
    return value.kind === 'call' ? { kind: 'effect', expr: value } : code;
  }
  return code;
}

function expr(node: ts.Expression, file: ts.SourceFile): Expr {
  const code: Expr = { kind: 'code', text: node.getText(file), level: levelOf(node) };
  if (ts.isParenthesizedExpression(node)) {
    // `(a?.b).c` ends the chain where `a?.b.c` does not, and `f((x, y))` passes one argument.
    const inner = node.expression;
    const comma =
      ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.CommaToken;
    return ts.isOptionalChain(inner) || comma ? code : expr(inner, file);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { kind: 'lit', value: node.text };
  }
  if (ts.isTemplateExpression(node)) {
    return {
      kind: 'template',
      parts: [node.head.rawText ?? '', ...node.templateSpans.map((t) => t.literal.rawText ?? '')],
      values: node.templateSpans.map((t) => expr(t.expression, file)),
    };
  }
  if (ts.isNumericLiteral(node)) return { kind: 'lit', value: Number(node.text) };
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
    if (node.elements.some(ts.isSpreadElement)) return code;
    return { kind: 'array', items: node.elements.map((e) => expr(e, file)) };
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return { kind: 'not', operand: expr(node.operand, file) };
  }
  if (ts.isBinaryExpression(node)) {
    const op = BINARY[node.operatorToken.kind];
    if (op)
      return { kind: 'binary', op, left: expr(node.left, file), right: expr(node.right, file) };
  }
  return code;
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
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return 2;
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
    ts.isNumericLiteral(node)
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
