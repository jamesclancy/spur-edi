import { readFileSync } from 'node:fs';
import { type ExecutionResult, graphql } from 'graphql';
import type { SpurContext } from '../src/builder.ts';
import { schema } from '../src/schema/index.ts';
import { createStubContext } from '../src/stub-context.ts';

export const repoFile = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

export const testFile = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** Runs one operation against the schema with a fresh stub context unless one is given. */
// The data shape depends on the operation; tests index into it.
// biome-ignore lint/suspicious/noExplicitAny: test results are read dynamically
export async function run<T = any>(
  source: string,
  variableValues: Record<string, unknown> = {},
  contextValue: SpurContext = createStubContext(),
): Promise<ExecutionResult<T>> {
  return (await graphql({ schema, source, variableValues, contextValue })) as ExecutionResult<T>;
}
