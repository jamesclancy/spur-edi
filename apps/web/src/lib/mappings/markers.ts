// Editor markers for the mapping studio (WP-511): compile UserErrors from `saveMappingDraft`
// (REQ-SCR-001) and runtime ScriptErrors from `testMapping` (REQ-SCR-008). Pure.
import type { EditorMarker, UserErrorLike } from '../grammars/yaml';

export type { EditorMarker, UserErrorLike };

export interface ScriptErrorLike {
  code: string;
  message: string;
  file?: string | null;
  line?: number | null;
  column?: number | null;
}

const POSITION_IN_MESSAGE = /^(?:[\w./@-]+\.ts):(\d+):(\d+)\b/;
const isPositive = (s: string | undefined) => s !== undefined && /^[1-9]\d*$/.test(s);

/** The line's last column plus one, so a marker spans to the end of the line. */
function lineEnd(source: string, line: number): number {
  return (source.split('\n')[line - 1]?.length ?? 0) + 1;
}

function markerAt(source: string, line: number, column: number, message: string): EditorMarker {
  const lines = source.split('\n').length;
  const l = Math.min(Math.max(1, line), lines);
  const end = lineEnd(source, l);
  const c = Math.min(Math.max(1, column), end);
  return {
    startLine: l,
    startColumn: c,
    endLine: l,
    endColumn: Math.max(end, c + 1),
    path: '',
    message,
  };
}

// SPEC-Q-236: UserError has no line or column, so the position is read from the end of `field`
// (`[…, "<line>", "<column>"]`) or a leading `file.ts:<line>:<column>` in the message; otherwise
// the marker sits on line 1.
/** One marker per compile UserError, at its line and column (REQ-SCR-001). */
export function compileErrorMarkers(
  source: string,
  errors: readonly UserErrorLike[],
): EditorMarker[] {
  return errors.map((e) => {
    const field = [...(e.field ?? [])];
    const column = field.at(-1);
    const line = field.at(-2);
    const fromMessage = POSITION_IN_MESSAGE.exec(e.message);
    const [l, c] =
      isPositive(line) && isPositive(column)
        ? [Number(line), Number(column)]
        : fromMessage
          ? [Number(fromMessage[1]), Number(fromMessage[2])]
          : [1, 1];
    return markerAt(source, l, c, `${e.code}: ${e.message}`);
  });
}

/** The marker of a runtime ScriptError, or null when it names no line (REQ-SCR-008). */
export function scriptErrorMarker(source: string, error: ScriptErrorLike): EditorMarker | null {
  if (!error.line) return null;
  return markerAt(source, error.line, error.column ?? 1, `${error.code}: ${error.message}`);
}
