import { isSpurError, type SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  MAX_DEPTH_KEYWORD,
  MAX_NESTING_DEPTH,
  parseGrammar,
  validateGrammar,
} from '../src/index.ts';
import { minimalBase } from './fixtures/valid/grammars.ts';

function spurErrorOf(run: () => unknown): SpurError {
  try {
    run();
  } catch (error) {
    if (isSpurError(error)) return error;
    throw error;
  }
  throw new Error('expected a SpurError');
}

const issuesOf = (error: SpurError) =>
  (error.details as { issues: { path: string; keyword: string; message: string }[] }).issues;

/** "Billion laughs": each level aliases the previous one nine times. */
function aliasBomb(levels: number): string {
  const lines = ['a0: &a0 [lol, lol, lol, lol, lol, lol, lol, lol, lol]'];
  for (let i = 1; i <= levels; i++) {
    const refs = Array.from({ length: 9 }, () => `*a${i - 1}`).join(', ');
    lines.push(`a${i}: &a${i} [${refs}]`);
  }
  return `${lines.join('\n')}\n`;
}

/** A grammar whose structure nests `depth` groups, the innermost holding record AAA. */
function nestedGrammar(depth: number): Record<string, unknown> {
  let node: Record<string, unknown> = { record: 'AAA' };
  for (let i = 0; i < depth; i++) node = { group: `G${i}`, children: [node] };
  return { ...minimalBase, structure: [node] };
}

/** The same grammar as JSON text, built by concatenation so the test itself cannot overflow. */
function nestedGrammarText(depth: number): string {
  const { structure: _, ...rest } = minimalBase;
  const open = Array.from(
    { length: depth },
    (_v, i) => `{"group":"G${depth - 1 - i}","children":[`,
  ).join('');
  const node = `${open}{"record":"AAA"}${']}'.repeat(depth)}`;
  return `${JSON.stringify(rest).slice(0, -1)},"structure":[${node}]}`;
}

describe('hostile input', () => {
  it('REQ-GRM-001 rejects a YAML alias bomb with SpurError', () => {
    const error = spurErrorOf(() => parseGrammar(aliasBomb(12), 'yaml'));
    expect(error.code).toBe('GRAMMAR_INVALID');
    expect(issuesOf(error)).toEqual([expect.objectContaining({ path: '', keyword: 'yaml' })]);
    expect(error.cause).toBeInstanceOf(Error);
  });

  it('REQ-GRM-001 rejects 3000 nested groups from JSON with SpurError maxDepth', () => {
    const error = spurErrorOf(() => parseGrammar(nestedGrammarText(3000), 'json'));
    expect(error.code).toBe('GRAMMAR_INVALID');
    const issues = issuesOf(error);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ keyword: MAX_DEPTH_KEYWORD });
    expect(issues[0]?.path).toMatch(/^\/structure\/0(\/children\/0)+/);
  });

  it('REQ-GRM-001 rejects 3000 nested groups from YAML with SpurError', () => {
    // Flow style keeps the text linear in depth; it is still valid YAML.
    const error = spurErrorOf(() => parseGrammar(nestedGrammarText(3000), 'yaml'));
    expect(error.code).toBe('GRAMMAR_INVALID');
    expect(issuesOf(error).length).toBeGreaterThan(0);
  });

  it('REQ-GRM-001 rejects deep nesting passed straight to validateGrammar', () => {
    const error = spurErrorOf(() => validateGrammar(nestedGrammar(3000)));
    expect(issuesOf(error)[0]).toMatchObject({ keyword: MAX_DEPTH_KEYWORD });
  });

  it('REQ-GRM-001 rejects deep nesting in any property, not only structure', () => {
    let deep: unknown = 'x';
    for (let i = 0; i < MAX_NESTING_DEPTH + 1; i++) deep = [deep];
    const error = spurErrorOf(() => validateGrammar({ ...minimalBase, example: deep }));
    expect(issuesOf(error)).toEqual([
      expect.objectContaining({
        keyword: MAX_DEPTH_KEYWORD,
        path: expect.stringMatching(/^\/example\/0/),
      }),
    ]);
  });

  it('REQ-GRM-001 accepts realistic nesting of 20 groups', () => {
    const doc = nestedGrammar(20);
    expect(JSON.parse(nestedGrammarText(20))).toEqual(doc);
    expect(parseGrammar(JSON.stringify(doc), 'json')).toEqual(doc);
    expect(parseGrammar(JSON.stringify(doc), 'yaml')).toEqual(doc);
  });
});
