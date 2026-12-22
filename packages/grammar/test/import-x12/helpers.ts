// Shared helpers for the X12 definition importer tests (WP-114). Every template here is invented
// and fictional (REQ-GRM-012, ADR-012).
import { SpurError } from '@spur/domain';
import { expect } from 'vitest';
import type { GrammarIssue } from '../../src/index.ts';
import { file, sampleFiles } from '../load.ts';

const templateFiles = import.meta.glob('../../../test-fixtures/x12-templates/*/input.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});
const docFiles = import.meta.glob('../../docs/x12-definition-template.md', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export interface TemplateFixture {
  readonly name: string;
  readonly template: Record<string, unknown>;
}

/** The template fixtures whose names start with `prefix`, sorted by name. */
export function fixtures(prefix: 'valid-' | 'invalid-'): TemplateFixture[] {
  return Object.entries(templateFiles)
    .map(([path, text]) => ({
      name: path.split('/').at(-2) as string,
      template: JSON.parse(text) as Record<string, unknown>,
    }))
    .filter((f) => f.name.startsWith(prefix))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

export const sampleText = (): string => file(sampleFiles, 'ZZ_DEMO_ORDER.sample.yaml');

export const docText = (): string => file(docFiles, 'x12-definition-template.md');

/** A loosely typed template under construction; tests write partly invalid shapes into it. */
export interface Draft {
  [key: string]: unknown;
  structure: unknown[];
  segments: { ZAA: Record<string, unknown>; [id: string]: unknown };
}

/** A small valid template with one invented segment; `change` edits a copy. */
export function template(change?: (t: Draft) => void): Record<string, unknown> {
  const t: Draft = {
    templateVersion: 1,
    transactionSet: 'ZZ5',
    messageType: 'ZZ_DEMO_UNIT',
    version: 1,
    x12Version: '00501',
    structure: [{ segment: 'ZAA', min: 1, max: 1 }],
    segments: { ZAA: { elements: [{ id: 'ZAA01', type: 'AN', max: 10 }] } },
  };
  change?.(t);
  return t;
}

/** The problems a rejected template reports. Fails when it is accepted. */
export function problems(run: () => unknown): GrammarIssue[] {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SpurError);
    expect((error as SpurError).code).toBe('GRAMMAR_INVALID');
    return (error as SpurError).details?.issues as GrammarIssue[];
  }
  throw new Error('expected GRAMMAR_INVALID');
}

/** Resolves a JSON Pointer in a value; `undefined` when a step is missing. */
export function resolvePointer(value: unknown, path: string): unknown {
  if (path === '') return value;
  let node: unknown = value;
  for (const raw of path.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (typeof node !== 'object' || node === null || !Object.hasOwn(node, key)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}
