// What the OpenNext AWS build must leave in `.open-next/` for the CDK construct
// (infra/cdk/src/constructs/next-site.ts) to deploy (WP-603 AC1, Q-695).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Folders and files the construct reads, relative to `.open-next/`. */
export const OPEN_NEXT_REQUIRED_PATHS = [
  // Static assets, uploaded to the private bucket under `_assets/`.
  'assets/_next/static',
  'assets/BUILD_ID',
  // The server function's bundle and its handler.
  'server-functions/default/index.mjs',
  // The workspace layout: the standalone server sits under the app's own path.
  'server-functions/default/apps/web/.next',
  'open-next.output.json',
] as const;

/** The problems with an OpenNext output folder; empty when the construct can deploy it. */
export function openNextOutputProblems(dir: string): string[] {
  const problems: string[] = [];
  for (const path of OPEN_NEXT_REQUIRED_PATHS) {
    if (!existsSync(join(dir, path))) problems.push(`missing ${path}`);
  }
  const output = join(dir, 'open-next.output.json');
  if (existsSync(output) && statSync(output).isFile()) {
    const parsed = JSON.parse(readFileSync(output, 'utf8')) as {
      origins?: { default?: { bundle?: string; handler?: string } };
    };
    if (parsed.origins?.default?.handler !== 'index.handler') {
      problems.push('open-next.output.json: the default origin must use index.handler');
    }
  }
  return problems;
}
