// The studio's Visual tab over the one draft (WP-835, REQ-WEB-015). The script text is the only
// source of truth: the graph is parsed from it, and a canvas edit prints back into it with the
// span-preserving printer (WP-831), so untouched steps keep their text and comments.
import { type MappingGraph, type ParseFailure, printMapping } from '@spur/mapping-graph';

/** How long the Visual tab waits after the last code edit before parsing again. */
export const VISUAL_DEBOUNCE_MS = 400;

/** A parse result as the worker sends it: the graph, or why there is none and where. */
export type Parsed =
  { ok: true; graph: MappingGraph } | { ok: false; reason: string; line?: number; column?: number };
export type ParseFailed = Extract<Parsed, { ok: false }>;

export interface ParseRequest {
  id: number;
  source: string;
}
export interface ParseResponse {
  id: number;
  result: Parsed;
}

/** One-based line and column of a character offset. */
function position(source: string, offset: number): { line: number; column: number } {
  const before = source.slice(0, Math.max(0, Math.min(offset, source.length)));
  const lines = before.split(/\r\n|\r|\n/);
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

export function toParsed(source: string, result: MappingGraph | ParseFailure): Parsed {
  if (result.kind === 'mapping') return { ok: true, graph: result };
  return {
    ok: false,
    reason: result.reason,
    ...(result.span ? position(source, result.span.start) : {}),
  };
}

/** The sentence the Visual tab shows instead of the canvas. */
export function unavailableText(failure: ParseFailed): string {
  const where =
    failure.line === undefined ? '' : ` (line ${failure.line}, column ${failure.column ?? 1})`;
  return `The Visual tab is unavailable: ${failure.reason}${where}. The Code tab still works.`;
}

/**
 * The canvas's graph with the text it was parsed from (`original`) and the draft text it stands
 * for (`text`). Edits keep `original`: the printer copies untouched steps from it, so a second edit
 * before the next parse still keeps every untouched line byte for byte.
 */
export interface Synced {
  graph: MappingGraph;
  original: string;
  text: string;
}

export const synced = (source: string, graph: MappingGraph): Synced => ({
  graph,
  original: source,
  text: source,
});

export function applyCanvasEdit(state: Synced, edited: MappingGraph): Synced {
  return {
    graph: edited,
    original: state.original,
    text: printMapping(edited, { original: state.original }),
  };
}
