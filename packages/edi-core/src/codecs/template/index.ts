// The `template` codec (WP-706, Q-744): write only. A mapping's output tree is rendered through
// the grammar's `syntax.template` text and encoded in `syntax.charset`; reading text with a
// template is refused with CONFIG_INVALID (REQ-GRM-014).
import { SpurError } from '@spur/domain';
import { type ParsedTemplate, parseTemplate } from '@spur/grammar';
import { encodeOrThrow, resolveCharset } from '../../charset/index.ts';
import type { CodecGrammar, EditypeCodec, TokenizeResult, WriteResult } from '../../codec.ts';
import type { Node } from '../../tree/types.ts';
import { TemplateCache } from './cache.ts';
import { type TemplateLimits, TemplateRenderer } from './render.ts';

export {
  estimateTemplateBytes,
  TEMPLATE_CACHE_LIMIT,
  TEMPLATE_CACHE_MAX_BYTES,
  TemplateCache,
} from './cache.ts';
export {
  MAX_TEMPLATE_OUTPUT_BYTES,
  MAX_TEMPLATE_WORK,
  type TemplateLimits,
  TemplateRenderer,
} from './render.ts';

/** The process-wide parsed templates, by grammar checksum (REQ-GRM-003). */
export const templateCache = new TemplateCache();

/**
 * The parsed template of a grammar, parsed once per checksum (REQ-GRM-003). Grammar validation
 * has already parsed it; a grammar that skipped validation fails here with GRAMMAR_INVALID.
 */
export function compiledTemplate(grammar: CodecGrammar): ParsedTemplate {
  return templateCache.getOrCreate(grammar.checksum, () => {
    const text = grammar.grammar.syntax?.template;
    if (text === undefined) {
      throw new SpurError('GRAMMAR_INVALID', 'The template grammar has no syntax.template');
    }
    const parsed = parseTemplate(text);
    if (parsed.ok) return parsed.template;
    const { line, column, reason } = parsed.error;
    throw new SpurError(
      'GRAMMAR_INVALID',
      `syntax.template does not parse at line ${line}, column ${column}: ${reason}`,
      { details: { line, column } },
    );
  });
}

/** Renders `tree` through the grammar's template and encodes it in the grammar's charset. */
export function writeTemplate(
  tree: Node,
  grammar: CodecGrammar,
  limits?: TemplateLimits,
): WriteResult {
  const template = compiledTemplate(grammar);
  const charset = resolveCharset(grammar.grammar.syntax?.charset);
  const renderer = new TemplateRenderer(charset, limits);
  const text = renderer.render(template, tree);
  // Values were checked against the charset; the template's own text comes from the grammar, so
  // a character it cannot carry is a grammar fault and throws FIELD_INVALID.
  return { bytes: encodeOrThrow(text, charset), issues: renderer.issues };
}

/** The `template` codec: `write` renders; `tokenize` throws CONFIG_INVALID (Q-744 point 1). */
export const templateCodec: EditypeCodec = {
  editype: 'template',
  tokenize(_input: Uint8Array, _grammar: CodecGrammar): TokenizeResult {
    throw new SpurError('CONFIG_INVALID', 'The template editype is write only; it cannot be read', {
      details: { editype: 'template' },
    });
  },
  write(tree: Node, grammar: CodecGrammar): WriteResult {
    return writeTemplate(tree, grammar);
  },
};
