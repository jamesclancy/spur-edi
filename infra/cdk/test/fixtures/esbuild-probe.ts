/**
 * WP-608k AC1 and AC3: bundled by the test with a function's entry options and placed in its
 * asset's `dist/`, so `esbuild` resolves exactly as the handler's does. It loads the handler,
 * compiles the mapping named by `argv[2]` and prints one JSON line.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
// infra/cdk does not depend on @spur/script-runtime; its dist is what the entries bundle.
import { compileMapping } from '../../../../packages/script-runtime/dist/index.js';

const mod = (await import(new URL('./index.js', import.meta.url).href)) as { handler?: unknown };
let esbuild: string | null = null;
try {
  esbuild = createRequire(import.meta.url).resolve('esbuild');
} catch {
  // a non-compiling asset has no esbuild package
}
const source = readFileSync(process.argv[2] ?? '', 'utf8');
try {
  const result = await compileMapping({ entry: { path: 'mapping.ts', source } });
  console.log(
    JSON.stringify({
      handler: typeof mod.handler,
      esbuild,
      ok: result.ok,
      scriptLength: result.ok ? result.compiledJs.length : 0,
    }),
  );
} catch (error) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
  console.log(
    JSON.stringify({
      handler: typeof mod.handler,
      esbuild,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      cause,
    }),
  );
}
