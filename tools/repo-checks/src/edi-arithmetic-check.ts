import { existsSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import ts from 'typescript';

/**
 * REQ-CON-005 (Q-013, Q-033): native arithmetic on branded EDI values is an error in edi-core
 * and engine. A branded EDI value is any type carrying the `__ediValue` property, as the
 * `EdiInteger`, `EdiDecimal` and `EdiNumeric` types in packages/edi-core/src/decimal do.
 * Arithmetic goes through `Decimal` methods instead.
 */

export const EDI_VALUE_BRAND = '__ediValue';

/** Packages the check covers, relative to the repository root. */
export const EDI_ARITHMETIC_PACKAGES = ['packages/edi-core', 'packages/engine'] as const;

export interface EdiArithmeticFinding {
  path: string;
  line: number;
  column: number;
  operator: string;
}

const K = ts.SyntaxKind;

const BINARY_OPERATORS = new Set<ts.SyntaxKind>([
  K.PlusToken,
  K.MinusToken,
  K.AsteriskToken,
  K.SlashToken,
  K.PercentToken,
  K.AsteriskAsteriskToken,
  K.PlusEqualsToken,
  K.MinusEqualsToken,
  K.AsteriskEqualsToken,
  K.SlashEqualsToken,
  K.PercentEqualsToken,
  K.AsteriskAsteriskEqualsToken,
]);

/** Unary `+x` and `-x` convert to a native number; `++` and `--` do arithmetic. */
const UNARY_OPERATORS = new Set<ts.SyntaxKind>([
  K.PlusToken,
  K.MinusToken,
  K.PlusPlusToken,
  K.MinusMinusToken,
]);

function isEdiValueType(checker: ts.TypeChecker, type: ts.Type): boolean {
  if (type.isUnion()) return type.types.some((t) => isEdiValueType(checker, t));
  const constraint = type.isTypeParameter() ? checker.getBaseConstraintOfType(type) : undefined;
  if (constraint && constraint !== type) return isEdiValueType(checker, constraint);
  return checker.getPropertyOfType(type, EDI_VALUE_BRAND) !== undefined;
}

/** Arithmetic with a branded EDI value operand in the given source files. */
export function findEdiArithmetic(
  program: ts.Program,
  include: (fileName: string) => boolean = () => true,
  root = program.getCurrentDirectory(),
): EdiArithmeticFinding[] {
  const checker = program.getTypeChecker();
  const findings: EdiArithmeticFinding[] = [];
  const branded = (node: ts.Expression) => isEdiValueType(checker, checker.getTypeAtLocation(node));

  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || !include(file.fileName)) continue;
    const report = (node: ts.Node, operator: ts.SyntaxKind) => {
      const pos = file.getLineAndCharacterOfPosition(node.getStart(file));
      findings.push({
        path: relative(root, file.fileName).split(sep).join('/'),
        line: pos.line + 1,
        column: pos.character + 1,
        operator: ts.tokenToString(operator) ?? String(operator),
      });
    };
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && BINARY_OPERATORS.has(node.operatorToken.kind)) {
        if (branded(node.left) || branded(node.right)) report(node, node.operatorToken.kind);
      } else if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        UNARY_OPERATORS.has(node.operator) &&
        branded(node.operand)
      ) {
        report(node, node.operator);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return findings;
}

/** Builds a program from a tsconfig.json, as `tsc -p` would. */
export function programFromTsconfig(tsconfigPath: string): ts.Program {
  const config = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (config.error) {
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(tsconfigPath));
  return ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
}

/** Runs the check over every covered package that exists in the repository. */
export function checkEdiArithmetic(root: string): EdiArithmeticFinding[] {
  return EDI_ARITHMETIC_PACKAGES.flatMap((pkg) => {
    const dir = join(root, pkg);
    const tsconfig = join(dir, 'tsconfig.json');
    if (!existsSync(tsconfig)) return [];
    const inPackage = (fileName: string) =>
      !relative(dir, fileName).startsWith('..') && !/[\\/](node_modules|dist)[\\/]/.test(fileName);
    return findEdiArithmetic(programFromTsconfig(tsconfig), inPackage, root);
  });
}
