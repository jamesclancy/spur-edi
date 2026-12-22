import { importX12Definition } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import { listGoldenCases, runGoldenCases } from '../src/index.ts';

// Golden suite for the X12 definition importer (WP-114). Every template is invented and
// fictional (REQ-GRM-012, ADR-012). A `valid-*` case stores the imported grammar and code lists
// as expected-output.json; an `invalid-*` case stores the problems as expected-issues.json.

function problems(input: unknown): unknown[] {
  try {
    importX12Definition(input);
  } catch (error) {
    const spur = error as { code?: string; details?: { issues?: unknown[] } };
    expect(spur.code).toBe('GRAMMAR_INVALID');
    return spur.details?.issues ?? [];
  }
  throw new Error('expected the template to be rejected');
}

runGoldenCases('x12-templates', (input, goldenCase) => {
  const template: unknown = JSON.parse(input.toString('utf8'));
  if (goldenCase.name.startsWith('invalid-')) return { issues: problems(template) };
  return { output: `${JSON.stringify(importX12Definition(template), null, 2)}\n` };
});

describe('x12 definition template fixtures (WP-114)', () => {
  it('REQ-GRM-012 at least three valid and six invalid templates', () => {
    const names = listGoldenCases('x12-templates').map((c) => c.name);
    expect(names.filter((n) => n.startsWith('valid-')).length).toBeGreaterThanOrEqual(3);
    expect(names.filter((n) => n.startsWith('invalid-')).length).toBeGreaterThanOrEqual(6);
  });
});
