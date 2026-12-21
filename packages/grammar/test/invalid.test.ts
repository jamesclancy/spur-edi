import { isSpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { type GrammarIssue, parseGrammar } from '../src/index.ts';
import { invalidFixtures } from './load.ts';

interface Expected {
  path: string;
  keyword: string;
}

const cases = Object.entries(invalidFixtures)
  .filter(([path]) => !path.endsWith('.expected.json'))
  .map(([path, text]) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const stem = name.replace(/\.(yaml|json)$/, '');
    const expectedText = invalidFixtures[path.replace(name, `${stem}.expected.json`)];
    if (expectedText === undefined) throw new Error(`no expected file for ${name}`);
    const format: 'yaml' | 'json' = name.endsWith('.json') ? 'json' : 'yaml';
    return { name, text, format, expected: JSON.parse(expectedText) as Expected };
  })
  .sort((a, b) => a.name.localeCompare(b.name));

function issuesOf(text: string, format: 'yaml' | 'json'): GrammarIssue[] {
  try {
    parseGrammar(text, format);
  } catch (error) {
    if (!isSpurError(error)) throw error;
    expect(error.code).toBe('GRAMMAR_INVALID');
    return (error.details as { issues: GrammarIssue[] }).issues;
  }
  throw new Error('expected parseGrammar to throw');
}

describe('invalid grammar fixtures', () => {
  it('REQ-GRM-001 has at least 20 invalid fixtures', () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });

  it.each(cases)('REQ-GRM-001 REQ-CON-003 rejects $name with path and keyword', (c) => {
    const issues = issuesOf(c.text, c.format);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues).toContainEqual(expect.objectContaining(c.expected));
    for (const issue of issues) expect(issue.message.length).toBeGreaterThan(0);
  });
});
