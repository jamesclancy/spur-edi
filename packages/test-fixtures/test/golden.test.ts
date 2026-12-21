import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkGoldenCase,
  fixturesRoot,
  GOLDEN_UPDATE_ENV,
  isGoldenUpdate,
  listGoldenCases,
} from '../src/index.ts';

let root: string;

function writeCase(name: string, files: Record<string, string>): void {
  const dir = join(root, 'demo', name);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
}

const caseNamed = (name: string) => {
  const found = listGoldenCases('demo', { root }).find((c) => c.name === name);
  if (found === undefined) throw new Error(`no case ${name}`);
  return found;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'spur-golden-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('section-17 golden harness (AC9, REQ-CON-010)', () => {
  it('section-17 golden lists cases sorted and reads the input', () => {
    writeCase('b', { 'input.edi': 'B' });
    writeCase('a', { 'input.edi': 'A' });
    writeFileSync(join(root, 'demo', 'README'), 'not a case');
    const cases = listGoldenCases('demo', { root });
    expect(cases.map((c) => [c.name, c.input.toString()])).toEqual([
      ['a', 'A'],
      ['b', 'B'],
    ]);
    expect(cases[0]?.editype).toBe('demo');
  });

  it('section-17 golden passes when results equal the stored files', () => {
    writeCase('ok', {
      'input.edi': 'x',
      'expected-tree.json': '{\n  "rec": "A",\n  "f": {}\n}\n',
      'expected-output.edi': 'out',
      'expected-issues.json': '[\n  {\n    "code": "FIELD_INVALID"\n  }\n]\n',
    });
    const result = {
      tree: { rec: 'A', f: {} },
      output: 'out',
      issues: [{ code: 'FIELD_INVALID' }],
    };
    expect(checkGoldenCase(caseNamed('ok'), result, { update: false })).toEqual([]);
  });

  it('section-17 golden fails when an output differs, then golden:update rewrites it so the next run passes', () => {
    writeCase('drift', {
      'input.edi': 'x',
      'expected-tree.json': '{\n  "rec": "OLD",\n  "f": {}\n}\n',
      'expected-output.edi': 'old',
    });
    const c = caseNamed('drift');
    const result = { tree: { rec: 'NEW', f: {} }, output: new TextEncoder().encode('new') };
    const mismatches = checkGoldenCase(c, result, { update: false });
    expect(mismatches.map((m) => [m.file, m.problem])).toEqual([
      ['expected-tree.json', 'differs'],
      ['expected-output.edi', 'differs'],
    ]);
    expect(mismatches[1]).toMatchObject({ expected: 'old', actual: 'new' });

    expect(checkGoldenCase(c, result, { update: true })).toEqual([]);
    expect(readFileSync(join(c.dir, 'expected-output.edi'), 'utf8')).toBe('new');
    expect(checkGoldenCase(c, result, { update: false })).toEqual([]);
  });

  it('section-17 golden reports missing and unexpected files; update creates and deletes them', () => {
    writeCase('shape', { 'input.x12': 'x', 'expected-issues.json': '[]\n' });
    const c = caseNamed('shape');
    const result = { output: 'o', issues: [] };
    expect(checkGoldenCase(c, result, { update: false }).map((m) => [m.file, m.problem])).toEqual([
      ['expected-output.x12', 'missing'],
      ['expected-issues.json', 'unexpected'],
    ]);
    checkGoldenCase(c, result, { update: true });
    expect(existsSync(join(c.dir, 'expected-output.x12'))).toBe(true);
    expect(existsSync(join(c.dir, 'expected-issues.json'))).toBe(false);
    expect(checkGoldenCase(c, result, { update: false })).toEqual([]);
  });

  it('section-17 golden update mode follows SPUR_GOLDEN_UPDATE=1', () => {
    expect(isGoldenUpdate({ [GOLDEN_UPDATE_ENV]: '1' })).toBe(true);
    expect(isGoldenUpdate({ [GOLDEN_UPDATE_ENV]: 'true' })).toBe(false);
    expect(isGoldenUpdate({})).toBe(false);
    writeCase('env', { 'input.edi': 'x' });
    const previous = process.env[GOLDEN_UPDATE_ENV];
    process.env[GOLDEN_UPDATE_ENV] = '1';
    try {
      expect(checkGoldenCase(caseNamed('env'), { output: 'y' })).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env[GOLDEN_UPDATE_ENV];
      else process.env[GOLDEN_UPDATE_ENV] = previous;
    }
    expect(readFileSync(join(root, 'demo', 'env', 'expected-output.edi'), 'utf8')).toBe('y');
  });

  it('section-17 golden rejects malformed case folders', () => {
    expect(() => listGoldenCases('nope', { root })).toThrow(/No golden cases folder/);
    writeCase('none', { 'expected-tree.json': '{}' });
    expect(() => listGoldenCases('demo', { root })).toThrow(/exactly one input file/);
    rmSync(join(root, 'demo'), { recursive: true });
    writeCase('two', { 'input.a': '1', 'expected-output.a': '', 'expected-output.b': '' });
    expect(() => checkGoldenCase(caseNamed('two'), {}, { update: false })).toThrow(
      /at most one expected-output file/,
    );
  });

  it('REQ-CON-010 pnpm golden:update runs the tests with SPUR_GOLDEN_UPDATE=1, uncached', () => {
    const repo = join(fixturesRoot(), '..', '..');
    const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
    expect(pkg.scripts['golden:update']).toBe('SPUR_GOLDEN_UPDATE=1 turbo run test --force');
    const turbo = JSON.parse(readFileSync(join(repo, 'turbo.json'), 'utf8'));
    expect(turbo.tasks.test.env).toContain(GOLDEN_UPDATE_ENV);
    expect(existsSync(join(fixturesRoot(), 'tree'))).toBe(true);
  });
});
