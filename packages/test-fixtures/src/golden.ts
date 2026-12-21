import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** File names inside a case folder `<editype>/<case>/` (section 17 Golden). */
export const GOLDEN_FILES = {
  /** Exactly one `input.<ext>`. */
  inputPrefix: 'input',
  tree: 'expected-tree.json',
  /** `expected-output.<ext>`; a new file takes the input's extension. */
  outputPrefix: 'expected-output',
  /** Optional; absent means no issues. */
  issues: 'expected-issues.json',
} as const;

/** Environment variable that switches the harness from comparing to rewriting (REQ-CON-010). */
export const GOLDEN_UPDATE_ENV = 'SPUR_GOLDEN_UPDATE';

export interface GoldenCase {
  readonly editype: string;
  readonly name: string;
  readonly dir: string;
  readonly inputFile: string;
  readonly input: Buffer;
}

/** What the code under test produced for a case. Omit a member the case does not exercise. */
export interface GoldenResult {
  readonly tree?: unknown;
  readonly output?: string | Uint8Array;
  readonly issues?: readonly unknown[];
}

export interface GoldenMismatch {
  readonly file: string;
  /** `missing`: no stored file; `differs`: content differs; `unexpected`: stored file not produced. */
  readonly problem: 'missing' | 'differs' | 'unexpected';
  readonly expected?: string;
  readonly actual?: string;
}

export interface GoldenOptions {
  /** Folder holding the `<editype>/` folders. Defaults to this package's root. */
  readonly root?: string;
  /** Rewrite stored files instead of comparing. Defaults to `SPUR_GOLDEN_UPDATE=1`. */
  readonly update?: boolean;
}

/** The `@spur/test-fixtures` package root, from `src/` or `dist/`. */
export function fixturesRoot(): string {
  return fileURLToPath(new URL('..', import.meta.url));
}

export function isGoldenUpdate(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GOLDEN_UPDATE_ENV] === '1';
}

/** Every case of an editype, sorted by name. */
export function listGoldenCases(editype: string, options: GoldenOptions = {}): GoldenCase[] {
  const base = join(options.root ?? fixturesRoot(), editype);
  if (!existsSync(base)) throw new Error(`No golden cases folder for editype ${editype}`);
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => {
      const dir = join(base, name);
      const inputFile = join(dir, onlyFile(dir, GOLDEN_FILES.inputPrefix, true) as string);
      return { editype, name, dir, inputFile, input: readFileSync(inputFile) };
    });
}

/**
 * Compares a result with the case's stored files. In update mode, rewrites them (and deletes
 * stored files the result no longer produces) and returns no mismatches.
 */
export function checkGoldenCase(
  goldenCase: GoldenCase,
  result: GoldenResult,
  options: GoldenOptions = {},
): GoldenMismatch[] {
  const update = options.update ?? isGoldenUpdate();
  const outputName =
    onlyFile(goldenCase.dir, GOLDEN_FILES.outputPrefix, false) ??
    `${GOLDEN_FILES.outputPrefix}${extname(goldenCase.inputFile)}`;
  const issues =
    result.issues === undefined || result.issues.length === 0 ? undefined : result.issues;
  const actual: Array<[string, Buffer | undefined]> = [
    [GOLDEN_FILES.tree, result.tree === undefined ? undefined : json(result.tree)],
    [outputName, result.output === undefined ? undefined : Buffer.from(result.output)],
    [GOLDEN_FILES.issues, issues === undefined ? undefined : json(issues)],
  ];
  const mismatches: GoldenMismatch[] = [];
  for (const [file, content] of actual) {
    const path = join(goldenCase.dir, file);
    const stored = existsSync(path) ? readFileSync(path) : undefined;
    if (stored === undefined && content === undefined) continue;
    if (stored !== undefined && content !== undefined && stored.equals(content)) continue;
    if (update) {
      if (content === undefined) rmSync(path);
      else writeFileSync(path, content);
      continue;
    }
    mismatches.push({
      file,
      problem: stored === undefined ? 'missing' : content === undefined ? 'unexpected' : 'differs',
      ...(stored === undefined ? {} : { expected: stored.toString('utf8') }),
      ...(content === undefined ? {} : { actual: content.toString('utf8') }),
    });
  }
  return mismatches;
}

/**
 * Registers one Vitest test per case of `editype`. A test fails when a result differs from its
 * stored file; `pnpm golden:update` rewrites the files instead (section 17 Golden, REQ-CON-010).
 */
export function runGoldenCases(
  editype: string,
  fn: (input: Buffer, goldenCase: GoldenCase) => GoldenResult | Promise<GoldenResult>,
  options: GoldenOptions = {},
): void {
  const cases = listGoldenCases(editype, options);
  describe(`golden ${editype}`, () => {
    for (const goldenCase of cases) {
      it(`section-17 golden ${editype}/${goldenCase.name}`, async () => {
        const result = await fn(goldenCase.input, goldenCase);
        for (const m of checkGoldenCase(goldenCase, result, options)) {
          const hint = `${editype}/${goldenCase.name}/${m.file}: ${m.problem}; if intended, run pnpm golden:update and explain why in the PR`;
          expect(m.actual, hint).toBe(m.expected);
        }
      });
    }
  });
}

function json(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
}

function onlyFile(dir: string, prefix: string, required: boolean): string | undefined {
  const matches = readdirSync(dir).filter(
    (name) => name === prefix || name.startsWith(`${prefix}.`),
  );
  if (matches.length > 1 || (required && matches.length === 0)) {
    throw new Error(
      `Golden case ${dir} needs ${required ? 'exactly' : 'at most'} one ${prefix} file`,
    );
  }
  return matches[0];
}
