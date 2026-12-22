// Hover and completion content for path and field literals (WP-511, Q-230, REQ-GRM-018): the
// literal under the cursor (literals.ts) answered from WP-206's `pathDocs`, `fieldDocs` and
// `listCompletions`. Pure data, so the Monaco providers stay thin and tests need no browser.
import type { LayerId, ResolvedGrammar } from '@spur/grammar';
import {
  type CodeListSource,
  type Completion,
  type FieldDoc,
  fieldDocs,
  listCompletions,
  type NodeDoc,
  type PathDoc,
  pathDocs,
} from '@spur/grammar/typegen';
import { type LiteralContext, literalAt, type Side } from './literals';

/** One side's grammar: resolved, with display labels per layer and code meanings. */
export interface SideGrammar {
  resolved: ResolvedGrammar;
  labels: ReadonlyMap<LayerId, string>;
  codeLists?: CodeListSource;
}

export type StudioGrammars = Partial<Record<Side, SideGrammar>>;

export interface HoverContent {
  /** Markdown blocks; Monaco renders them without HTML. */
  contents: string[];
  start: number;
  end: number;
}

export interface CompletionContent {
  label: string;
  insertText: string;
  detail: string;
  documentation: string;
  kind: Completion['kind'] | 'field';
  /** Offsets of the text the item replaces. */
  start: number;
  end: number;
}

const MAX_CODES = 25;

/** Markdown special characters escaped, so grammar text is shown as written. */
const md = (s: string) => s.replace(/([\\`*_{}[\]()#+\-.!|<>])/g, '\\$1');

const layerLabel = (g: SideGrammar, layer: LayerId) => g.labels.get(layer) ?? layer;

/** Title, usage, description, example, code meanings, notes and layers as Markdown (Q-230). */
export function docMarkdown(heading: string, doc: NodeDoc, g: SideGrammar): string {
  const out = [`**${md(heading)}**${doc.title ? ` ${md(doc.title)}` : ''}`];
  if (doc.usage) out.push(`Usage: ${doc.usage}`);
  if (doc.deprecated) out.push(`Deprecated: ${md(doc.deprecated)}`);
  // Descriptions are Markdown in the grammar (REQ-GRM-015); Monaco renders them without HTML.
  if (doc.description) out.push(doc.description);
  if (doc.example) out.push(`Example: \`${doc.example.replaceAll('`', "'")}\``);
  if (doc.codes.length > 0) {
    const shown = doc.codes.slice(0, MAX_CODES).map((c) => `- \`${c.code}\` ${md(c.meaning)}`);
    const more = doc.codes.length - shown.length;
    out.push(
      `Codes (${md(doc.codeList ?? '')}):\n${shown.join('\n')}${more > 0 ? `\n- and ${more} more` : ''}`,
    );
  } else if (doc.codeList) {
    out.push(`Codes: ${md(doc.codeList)}`);
  }
  if (doc.notes)
    out.push(`Notes (${md(layerLabel(g, doc.layers.notes ?? doc.layer))}): ${doc.notes}`);
  out.push(`Layer: ${md(layerLabel(g, doc.layer))}`);
  return out.join('\n\n');
}

function lookup(
  ctx: LiteralContext,
  g: SideGrammar,
): { heading: string; doc: PathDoc | FieldDoc } | null {
  if (ctx.kind === 'path') {
    const doc = pathDocs(g.resolved, ctx.text);
    return doc ? { heading: doc.path, doc } : null;
  }
  const doc = fieldDocs(g.resolved, ctx.recordPath, ctx.text, { codeLists: g.codeLists });
  return doc ? { heading: `${doc.record} ${doc.field}`, doc } : null;
}

/** Hover for the path or field literal at `offset`, or null when there is none to document. */
export function hoverAt(
  source: string,
  offset: number,
  grammars: StudioGrammars,
): HoverContent | null {
  const ctx = literalAt(source, offset);
  const g = ctx ? grammars[ctx.side] : undefined;
  if (!ctx || !g) return null;
  const found = lookup(ctx, g);
  if (!found) return null;
  return { contents: [docMarkdown(found.heading, found.doc, g)], start: ctx.start, end: ctx.end };
}

/**
 * The fields of the record `recordPath` selects, with their documentation from WP-206's
 * `fieldDocs` (REQ-GRM-018). Composite sub-fields are addressed `C212.7140`.
 */
export function recordFields(g: SideGrammar, recordPath: string): FieldDoc[] {
  const record = recordPath ? pathDocs(g.resolved, recordPath)?.record : undefined;
  const fields = record ? (g.resolved.grammar.records?.[record]?.fields ?? []) : [];
  const addresses = fields.flatMap((f) =>
    f.composite ? f.composite.map((sub) => `${f.id}.${sub.id}`) : [f.id],
  );
  return addresses.flatMap((address) => {
    const doc = fieldDocs(g.resolved, recordPath, address, { codeLists: g.codeLists });
    return doc ? [doc] : [];
  });
}

/**
 * Completion items for the literal being typed at `offset`: the next path steps, or for a field
 * literal (`lin.get('')`) the fields of the receiver's record (Q-230, REQ-GRM-018).
 */
export function completionsAt(
  source: string,
  offset: number,
  grammars: StudioGrammars,
): CompletionContent[] {
  const ctx = literalAt(source, offset);
  const g = ctx ? grammars[ctx.side] : undefined;
  if (!ctx || !g) return [];
  if (ctx.kind === 'field') {
    return recordFields(g, ctx.recordPath)
      .filter((f) => f.field.startsWith(ctx.prefix))
      .map((f) => ({
        label: f.field,
        insertText: f.field,
        detail: `field${f.title ? ` · ${f.title}` : ''}`,
        documentation: docMarkdown(`${f.record} ${f.field}`, f, g),
        kind: 'field' as const,
        start: ctx.start,
        end: offset,
      }));
  }
  const cut = ctx.prefix.lastIndexOf('/');
  const start = ctx.start + cut + 1;
  return listCompletions(g.resolved, ctx.prefix).map((c) => ({
    label: c.step,
    insertText: c.step,
    detail: `${c.kind}${c.doc.title ? ` · ${c.doc.title}` : ''}`,
    documentation: docMarkdown(c.path, c.doc, g),
    kind: c.kind,
    start,
    end: offset,
  }));
}
