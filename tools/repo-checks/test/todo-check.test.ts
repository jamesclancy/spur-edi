import { describe, expect, it } from 'vitest';
import {
  checkWorkspaceTodos,
  findUnlinkedMarkers,
  isCheckedSourceFile,
} from '../src/todo-check.ts';
import { readFixture, repoRoot } from './helpers.ts';

const scan = (file: string) => findUnlinkedMarkers(`todo/${file}`, readFixture('todo', file));

// Marker words never appear literally in this file: todo-check scans tracked tests too.
// The cases live in test/fixtures/todo/, which todo-check skips.

describe('todo-check', () => {
  it('REQ-CON-009 section 17 gate 9 todo-check fails on a marker without an id ("fix later")', () => {
    const expected = readFixture('todo', 'unlinked.ts').split('\n')[1];
    expect(expected).toMatch(/fix later$/);
    expect(scan('unlinked.ts')).toEqual([{ path: 'todo/unlinked.ts', line: 2, text: expected }]);
  });

  it('REQ-CON-009 section 17 gate 9 todo-check fails on the second marker word without an id', () => {
    expect(scan('fixme-unlinked.ts')).toHaveLength(1);
  });

  it('REQ-CON-009 section 17 gate 9 todo-check passes a marker naming a work package', () => {
    expect(scan('linked-wp.ts')).toEqual([]);
  });

  it('REQ-CON-009 section 17 gate 9 todo-check passes markers naming a question or work package id', () => {
    expect(scan('linked-question.ts')).toEqual([]);
  });

  it('REQ-CON-009 section 17 gate 9 todo-check ignores lower-case words', () => {
    expect(scan('lowercase-word.ts')).toEqual([]);
  });

  it('REQ-CON-009 section 17 gate 9 todo-check selects source files and skips its own fixtures', () => {
    expect(isCheckedSourceFile('packages/engine/src/merge.ts')).toBe(true);
    expect(isCheckedSourceFile('.github/workflows/ci.yml')).toBe(true);
    expect(isCheckedSourceFile('packages/biome/plugins/no-date-now.grit')).toBe(true);
    expect(isCheckedSourceFile('specs/sections/17-testing.md')).toBe(false);
    expect(isCheckedSourceFile('pnpm-lock.yaml')).toBe(false);
    expect(isCheckedSourceFile('tools/repo-checks/test/fixtures/todo/unlinked.ts')).toBe(false);
    expect(isCheckedSourceFile('tools/repo-checks/test/lint-fixtures/packages/domain/x.ts')).toBe(
      false,
    );
  });

  it('REQ-CON-009 section 17 gate 9 todo-check passes on the real workspace', () => {
    expect(checkWorkspaceTodos(repoRoot)).toEqual([]);
  });
});
