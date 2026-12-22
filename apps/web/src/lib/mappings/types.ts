// Type loading for the mapping studio's Monaco TypeScript (WP-511, REQ-GRM-013): the frozen SDK
// declarations plus WP-206's generated types for the mapping's from and to message types, which
// augment `MessageTypes`. Pure, so tests check it with the TypeScript compiler.
import type { ResolvedGrammar } from '@spur/grammar';
import { generateMessageTypes } from '@spur/grammar/typegen';

export interface ExtraLib {
  /** A `file:///` path, so TypeScript resolves `@spur/mapping-sdk` from node_modules. */
  filePath: string;
  content: string;
}

export const SDK_LIB_PATH = 'file:///node_modules/@spur/mapping-sdk/index.d.ts';
export const SDK_PACKAGE_PATH = 'file:///node_modules/@spur/mapping-sdk/package.json';
export const GENERATED_LIB_PATH = 'file:///spur-generated/message-types.d.ts';
export const MAPPING_MODEL_PATH = 'file:///mapping.ts';

/**
 * The extra libs: the SDK package and, when any grammar resolved, its generated message types.
 * A message type given by both sides (a mapping from a type to itself) is generated once.
 */
export function studioLibs(sdkIndexDts: string, grammars: readonly ResolvedGrammar[]): ExtraLib[] {
  const unique = grammars.filter(
    (g, i) => grammars.findIndex((h) => h.grammar.messageType === g.grammar.messageType) === i,
  );
  const libs: ExtraLib[] = [
    { filePath: SDK_LIB_PATH, content: sdkIndexDts },
    {
      filePath: SDK_PACKAGE_PATH,
      content: JSON.stringify({ name: '@spur/mapping-sdk', types: 'index.d.ts' }),
    },
  ];
  if (unique.length > 0) {
    libs.push({ filePath: GENERATED_LIB_PATH, content: generateMessageTypes(unique) });
  }
  return libs;
}

/** A `defineMapping` skeleton for new mappings and mappings without source. */
export function mappingSkeleton(
  from: { editype: string; messageType: string },
  to: { editype: string; messageType: string },
): string {
  return [
    "import { defineMapping } from '@spur/mapping-sdk';",
    '',
    'export default defineMapping({',
    `  from: { editype: '${from.editype}', messageType: '${from.messageType}' },`,
    `  to: { editype: '${to.editype}', messageType: '${to.messageType}' },`,
    '  map(inn, ctx) {',
    '    const out = ctx.newDoc();',
    '    return out;',
    '  },',
    '});',
    '',
  ].join('\n');
}
