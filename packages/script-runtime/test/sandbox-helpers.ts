import type { ScriptBundle } from '@spur/ports';
import { compileMapping } from '../src/compile.ts';

/** Compiles a TypeScript mapping with the WP-201 compiler into a `ScriptBundle`. */
export async function compileBundle(
  source: string,
  kind: ScriptBundle['kind'] = 'mapping',
): Promise<ScriptBundle> {
  const result = await compileMapping({ entry: { path: 'mapping.ts', source } });
  if (!result.ok) throw new Error(`compile failed: ${JSON.stringify(result.diagnostics)}`);
  return {
    kind,
    mappingVersionId: '0190a000-0000-7000-8000-0000000000b1',
    compiledJs: result.compiledJs,
    sourceMap: result.sourceMap,
    sdkVersion: result.sdkVersion,
    sourceHash: result.sourceHash,
  };
}
