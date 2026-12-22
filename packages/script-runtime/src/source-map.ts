import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { SCRIPT_FILENAME } from './abi.ts';

/** The `ScriptSourceLocation` shape of packages/ports: a TypeScript file, 1-based line and column. */
export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

/** A position in the compiled script, 1-based like a stack frame's line and column. */
export interface GeneratedPosition {
  line: number;
  column: number;
}

export interface MapStackOptions {
  /** Only frames in this file are mapped. Default `SCRIPT_FILENAME`. */
  generatedFile?: string;
}

type SourceMapInput = string | TraceMap;

const toTraceMap = (sourceMap: SourceMapInput): TraceMap =>
  typeof sourceMap === 'string' ? new TraceMap(sourceMap) : sourceMap;

/**
 * Maps a generated position back to the mapping source (REQ-SCR-008). Returns null when the
 * position has no mapping, for example inside the bundle's own helpers.
 */
export function resolveSourceLocation(
  sourceMap: SourceMapInput,
  position: GeneratedPosition,
): SourceLocation | null {
  if (position.line < 1 || position.column < 1) return null;
  const map = toTraceMap(sourceMap);
  const original = originalPositionFor(map, {
    line: position.line,
    column: position.column - 1,
  });
  if (original.source === null || original.line === null || original.column === null) {
    return null;
  }
  return { file: original.source, line: original.line, column: original.column + 1 };
}

// `file:line:col` or `file:line` (QuickJS without columns) at the end of a frame, optionally in
// parentheses: V8 `    at fn (mapping.js:3:9)`, `    at mapping.js:3:9`, QuickJS `    at fn (mapping.js:3)`.
const FRAME_LOCATION = /(\(?)([^\s()]+?):(\d+)(?::(\d+))?(\)?)\s*$/;

interface MappedFrame {
  location: SourceLocation;
  text: string;
}

/** Maps one stack frame that points into the generated file, or returns null. */
function mapFrame(map: TraceMap, frame: string, generatedFile: string): MappedFrame | null {
  const match = FRAME_LOCATION.exec(frame);
  if (match === null) return null;
  const [whole, open = '', file = '', line = '', column, close = ''] = match;
  if (file !== generatedFile) return null;
  const location = resolveSourceLocation(map, {
    line: Number(line),
    column: column === undefined ? 1 : Number(column),
  });
  if (location === null) return null;
  const mapped = `${open}${location.file}:${location.line}:${location.column}${close}`;
  return { location, text: frame.slice(0, frame.length - whole.length) + mapped };
}

/**
 * Rewrites each frame of a V8 or QuickJS stack string that points into the compiled script to the
 * TypeScript file, line and column (REQ-SCR-008). Frames that do not map are left as they are.
 */
export function mapStackTrace(
  sourceMap: SourceMapInput,
  stack: string,
  options: MapStackOptions = {},
): string {
  const generatedFile = options.generatedFile ?? SCRIPT_FILENAME;
  const map = toTraceMap(sourceMap);
  return stack
    .split('\n')
    .map((frame) => mapFrame(map, frame, generatedFile)?.text ?? frame)
    .join('\n');
}

/**
 * The source location of the first frame that maps, for a ScriptOutcome `location`.
 * Null if no frame points into the compiled script.
 */
export function topSourceLocation(
  sourceMap: SourceMapInput,
  stack: string,
  options: MapStackOptions = {},
): SourceLocation | null {
  const generatedFile = options.generatedFile ?? SCRIPT_FILENAME;
  const map = toTraceMap(sourceMap);
  for (const frame of stack.split('\n')) {
    const mapped = mapFrame(map, frame, generatedFile);
    if (mapped !== null) return mapped.location;
  }
  return null;
}
