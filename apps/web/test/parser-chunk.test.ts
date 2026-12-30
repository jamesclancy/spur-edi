// WP-835 AC5 (Q-970) bundle analysis over the console's module graph: the parser entry
// (`@spur/mapping-graph/parse`, which bundles `typescript`) is reachable only through the Visual
// tab's lazily imported pane and its worker. Static imports go into a route's first-load chunks;
// `import()` and `new Worker(new URL(...))` start chunks of their own that load only when run. The
// Playwright smoke (e2e/mappings-visual.spec.ts) checks the same in the built console.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const WEB = process.cwd();
const ROOT = resolve(WEB, '../..');
const PARSE = 'packages/mapping-graph/src/parse.ts';
const WORKER = 'apps/web/src/components/mappings/parse.worker.ts';
const STUDIO_PAGE = 'apps/web/src/app/t/[tenant]/config/mappings/[id]/page.tsx';

interface Edges {
  /** In the importing chunk. */
  static: string[];
  /** A chunk of their own: `import()` and worker URLs. */
  lazy: string[];
}

const EXTS = ['.ts', '.tsx', '/index.ts', '/index.tsx'];
function file(base: string): string | null {
  if (/\.tsx?$/.test(base) && existsSync(base)) return base;
  for (const ext of EXTS) if (existsSync(base + ext)) return base + ext;
  return null;
}

/** A workspace file, `npm:<name>` for a package outside the workspace, or null for assets. */
function resolveSpec(spec: string, from: string): string | null {
  if (spec.endsWith('.css') || spec.endsWith('.json')) return null;
  if (spec.startsWith('.')) return file(resolve(dirname(from), spec));
  const ws = /^@spur\/([^/]+)(?:\/(.+))?$/.exec(spec);
  if (ws) {
    const [, pkg, sub] = ws;
    const dir = join(ROOT, 'packages', pkg as string);
    if (!existsSync(dir)) return `npm:${spec}`;
    if (!sub) return file(join(dir, 'src/index'));
    const exp = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).exports?.[`./${sub}`];
    const target: string | undefined = typeof exp === 'string' ? exp : exp?.default;
    const src = target?.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '');
    return (src && file(join(dir, src))) ?? file(join(dir, 'src', sub));
  }
  const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
  return `npm:${name}`;
}

const cache = new Map<string, Edges>();
function edges(path: string): Edges {
  const hit = cache.get(path);
  if (hit) return hit;
  const out: Edges = { static: [], lazy: [] };
  cache.set(path, out);
  if (path.startsWith('npm:')) return out;
  const text = readFileSync(path, 'utf8');
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX);
  const add = (list: string[], spec: string) => {
    const r = resolveSpec(spec, path);
    if (r) list.push(r);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const typeOnly =
        node.importClause?.isTypeOnly ||
        (node.importClause &&
          !node.importClause.name &&
          node.importClause.namedBindings &&
          ts.isNamedImports(node.importClause.namedBindings) &&
          node.importClause.namedBindings.elements.length > 0 &&
          node.importClause.namedBindings.elements.every((e) => e.isTypeOnly));
      if (!typeOnly) add(out.static, node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly
    ) {
      add(out.static, node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      add(out.lazy, node.arguments[0].text);
    } else if (
      ts.isNewExpression(node) &&
      node.expression.getText(sf) === 'URL' &&
      node.arguments?.[0] &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[1]?.getText(sf) === 'import.meta.url'
    ) {
      add(out.lazy, node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const rel = (p: string) => (p.startsWith('npm:') ? p : relative(ROOT, p));

/** Every module in an entry's first-load chunks (static imports only), or in any chunk. */
function closure(entry: string, followLazy: boolean): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const p = stack.pop() as string;
    if (seen.has(rel(p))) continue;
    seen.add(rel(p));
    const e = edges(p);
    stack.push(...e.static, ...(followLazy ? e.lazy : []));
  }
  return seen;
}

function entries(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return entries(p);
    return /^(page|layout|loading|error|not-found|template)\.tsx$/.test(d.name) ? [p] : [];
  });
}

const APP = entries(join(WEB, 'src/app'));
const PARSER = [PARSE, 'npm:typescript'];

describe('WP-835 AC5 the parser chunk (Q-970)', () => {
  it('WP-835 AC5 Q-970 no route loads the parser or typescript in its first-load chunks', () => {
    expect(APP.length).toBeGreaterThan(20);
    for (const entry of APP) {
      const first = closure(entry, false);
      expect(
        PARSER.filter((m) => first.has(m)),
        rel(entry),
      ).toEqual([]);
    }
  });

  it('WP-835 AC5 Q-970 only the mapping studio can reach the parser at all, through its worker', () => {
    const reaching = APP.filter((entry) => closure(entry, true).has(PARSE)).map(rel);
    // Layouts wrap every page, so a layout reaching it would load it everywhere.
    expect(reaching).toEqual([STUDIO_PAGE]);
    expect(closure(join(ROOT, STUDIO_PAGE), true).has(WORKER)).toBe(true);
  });

  it('WP-835 AC5 Q-970 the studio reaches the canvas, the parser client and the worker only lazily', () => {
    const first = closure(join(ROOT, STUDIO_PAGE), false);
    for (const m of [
      WORKER,
      'apps/web/src/lib/mappings/parser-client.ts',
      'apps/web/src/components/mappings/mapping-visual.tsx',
      'npm:@xyflow/react',
    ]) {
      expect(first.has(m), m).toBe(false);
    }
  });

  it('WP-835 AC5 Q-970 the worker is the only chunk start that reaches the parser', () => {
    // Every module that imports the parser entry, statically or not.
    const all = new Set<string>();
    for (const entry of APP) for (const m of closure(entry, true)) all.add(m);
    const importers = [...all].filter(
      (m) => !m.startsWith('npm:') && edges(join(ROOT, m)).static.some((d) => rel(d) === PARSE),
    );
    expect(importers).toEqual([WORKER]);
    const workerStarts = [...all].filter(
      (m) => !m.startsWith('npm:') && edges(join(ROOT, m)).lazy.some((d) => rel(d) === WORKER),
    );
    expect(workerStarts).toEqual(['apps/web/src/lib/mappings/parser-client.ts']);
  });
});
