'use client';
import type { MappingGraph } from '@spur/mapping-graph';
import { Button } from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ConfigCodeListsQuery } from '../../lib/code-list-documents';
import type { StudioGrammars } from '../../lib/mappings/docs';
import { createParser, type MappingParser } from '../../lib/mappings/parser-client';
import {
  applyCanvasEdit,
  type ParseFailed,
  type Synced,
  synced,
  unavailableText,
  VISUAL_DEBOUNCE_MS,
} from '../../lib/mappings/visual';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';
import { MappingCanvas } from './mapping-canvas';

export interface MappingVisualProps {
  /** The draft text (or the version being viewed): the only source of truth. */
  source: string;
  /** Takes the draft text after a canvas edit. Without it the canvas is read-only (REQ-WEB-004). */
  onSource?: (text: string) => void;
  /** The Visual tab is showing: a stale graph is parsed again at once instead of debounced. */
  active: boolean;
  grammars: StudioGrammars;
  /** Opens the Code tab at a line (code nodes, parse failures). */
  onEditInCode: (line: number) => void;
  debounceMs?: number;
}

type View =
  | { kind: 'loading' }
  | { kind: 'graph'; state: Synced }
  | { kind: 'failed'; failure: ParseFailed; text: string };

const viewText = (view: View): string | null =>
  view.kind === 'graph' ? view.state.text : view.kind === 'failed' ? view.text : null;

/**
 * The studio's Visual tab (WP-835, REQ-WEB-015), loaded lazily with React Flow and the parser
 * client when the tab first opens (Q-970). The graph is parsed from the draft in a worker, at once
 * when the tab shows and debounced after code edits; replies for an older text are dropped. A
 * canvas edit prints into the draft through the span-preserving printer. While the graph is
 * behind the draft the canvas is read-only, so a canvas edit never prints over newer keystrokes.
 */
export default function MappingVisual(props: MappingVisualProps) {
  const {
    source,
    onSource,
    active,
    grammars,
    onEditInCode,
    debounceMs = VISUAL_DEBOUNCE_MS,
  } = props;
  const tenant = useTenant();
  const [parser, setParser] = useState<MappingParser | null>(null);
  const [view, setView] = useState<View>({ kind: 'loading' });
  const latest = useRef(source);
  latest.current = source;
  const wasActive = useRef(active);
  const editable = onSource !== undefined;
  const codeLists = useQuery({
    queryKey: ['code-lists', tenant],
    queryFn: () => clientQuery(ConfigCodeListsQuery, tenant),
    enabled: editable,
  });

  useEffect(() => {
    const p = createParser();
    setParser(p);
    return () => p.dispose();
  }, []);

  useEffect(() => {
    if (!parser) return;
    const shown = active && !wasActive.current;
    wasActive.current = active;
    if (viewText(view) === source) return;
    let cancelled = false;
    const timer = setTimeout(
      () => {
        void parser.parse(source).then((result) => {
          if (cancelled || latest.current !== source) return;
          setView(
            result.ok
              ? { kind: 'graph', state: synced(source, result.graph) }
              : { kind: 'failed', failure: result, text: source },
          );
        });
      },
      view.kind === 'loading' || shown ? 0 : debounceMs,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [parser, source, active, view, debounceMs]);

  const stale = viewText(view) !== source;
  const onChange =
    onSource && view.kind === 'graph' && !stale
      ? (edited: MappingGraph) => {
          const next = applyCanvasEdit(view.state, edited);
          setView({ kind: 'graph', state: next });
          onSource(next.text);
        }
      : undefined;

  return (
    <div className="flex flex-col gap-2">
      <div aria-live="polite" className="text-sm">
        {view.kind === 'loading' && <p>Loading the visual view…</p>}
        {view.kind !== 'loading' && stale && <p>Updating the canvas from the code…</p>}
      </div>
      {view.kind === 'failed' && (
        <div role="alert" className="flex flex-col items-start gap-2 text-sm">
          <p>{unavailableText(view.failure)}</p>
          {view.failure.line !== undefined && (
            <Button variant="secondary" onClick={() => onEditInCode(view.failure.line as number)}>
              Go to line {view.failure.line} in the Code tab
            </Button>
          )}
        </div>
      )}
      {view.kind === 'graph' && (
        <MappingCanvas
          graph={view.state.graph}
          {...(onChange ? { onChange } : {})}
          grammars={grammars}
          codeLists={codeLists.data?.codeLists ?? []}
          onEditInCode={({ line }) => onEditInCode(line)}
        />
      )}
    </div>
  );
}
